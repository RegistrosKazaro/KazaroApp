// Sincronización automática del stock (01/12/2026). Lo que se vigila: que nunca
// pise stock con datos incompletos, dudosos o de una base que no es la real.
import { test, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = path.join(os.tmpdir(), `kz_flexjob_${Date.now()}.db`);
const origen = path.resolve(import.meta.dirname, "../Kazaro.db");
const hayBase = fs.existsSync(origen);
let job, flexxus, db, ids;

before(async () => {
  if (!hayBase) return;
  fs.copyFileSync(origen, tmp);
  process.env.DB_PATH = tmp;
  ({ db } = await import("../src/db.js"));
  job = await import("../src/utils/flexxusStockJob.js");
  (await import("../src/integrations/flexxusCargados.js")).ensureTablasCargados(db);
  flexxus = await import("../src/integrations/flexxus.js");
  db.prepare("UPDATE Productos SET is_active = 0").run();
});

after(() => {
  try { db?.close(); } catch {}
  for (const ext of ["", "-wal", "-shm"]) { try { fs.unlinkSync(tmp + ext); } catch {} }
});

beforeEach(() => {
  if (!hayBase) return;
  db.prepare("DELETE FROM Productos WHERE ProductName LIKE 'FXJOB%'").run();
  db.prepare("DELETE FROM flexxus_stock").run();
  const cat = db.prepare("SELECT CategoriaID id FROM Categorias WHERE lower(CategoriaNombre) NOT LIKE '%uniforme%' LIMIT 1").get()?.id ?? 1;
  ids = {};
  for (const [c, stock, empresa] of [["9001", 10, 1], ["9002", 20, 1], ["9003", 30, 1], ["9004", 40, 1], ["9001", 77, 2]]) {
    ids[`${empresa}-${c}`] = db.prepare(
      "INSERT INTO Productos (ProductName, Code, Stock, Precio, CategoriaID, empresa_id, is_active) VALUES (?,?,?,0,?,?,1)"
    ).run(`FXJOB ${empresa} ${c}`, c, stock, cat, empresa).lastInsertRowid;
  }
});

const AHORA = Date.parse("2026-12-01T15:00:00Z"); // mediodía en Argentina
const art = (code, stock, extra = {}) => ({
  CODIGOARTICULO: `i${code}${extra.i ?? ""}`, CODIGOPARTICULAR: code, STOCKREAL: stock,
  FECHAMODIFICACION: extra.fecha ?? "2026-12-01 09:00:00",
});
const BASE = () => [art("9001", 11), art("9002", 22), art("9003", 33), art("9004", 44)];
/** Flexxus de mentira: guarda lo que le piden y pagina como el de verdad. */
const servidor = (data) => {
  const s = { data, pedidos: [], async llamar(ruta) {
    const p = Object.fromEntries(new URLSearchParams(ruta.split("?")[1]));
    s.pedidos.push(p);
    const l = Number(p.limit), o = Number(p.offset);
    return { data: s.data.slice(o * l, o * l + l), count: s.data.length };
  } };
  return s;
};
const stock = (k) => db.prepare("SELECT Stock s FROM Productos WHERE ProductID = ?").get(ids[k]).s;
const crear = (cliente, o = {}) => job.crearSincronizacion({ cliente, aplicar: true, reloj: () => AHORA, ...o });
const t = (nombre, fn) => test(nombre, { skip: !hayBase }, fn);

t("manda los parámetros que pidió Flexxus, con offset desde cero", async () => {
  const s = servidor(Array.from({ length: 2300 }, (_, i) => art(String(i), 1)));
  const filas = await flexxus.leerStock(s, { desde: "2026-12-01 10:00:00" });
  assert.equal(filas.length, 2300);
  assert.deepEqual(s.pedidos.map((p) => p.offset), ["0", "1", "2"]);
  assert.deepEqual(s.pedidos[0], { codigosdepositos: "001", limit: "1000", offset: "0", fechamodificacion: "2026-12-01 10:00:00" });
});

t("una lectura incompleta o rara da error", async () => {
  await assert.rejects(flexxus.leerStock({ llamar: async () => ({ data: BASE(), count: 99 }) }), /incompleta/);
  await assert.rejects(flexxus.leerStock({ llamar: async () => ({ message: "x" }) }), /no es una lista/);
});

t("exactamente 1000 artículos no pide de más ni falla", async () => {
  const s = servidor(Array.from({ length: 1000 }, (_, i) => art(String(i), 1)));
  assert.equal((await flexxus.leerStock(s)).length, 1000);
  assert.equal(s.pedidos.length, 1);
});

t("la primera vez lee todo y aplica; no toca Pazar", async () => {
  const r = await crear(servidor(BASE()))();
  assert.deepEqual([r.completa, r.aplicados], [true, 4]);
  assert.deepEqual([stock("1-9001"), stock("1-9004"), stock("2-9001")], [11, 44, 77]);
});

t("en modo prueba no cambia nada", async () => {
  const r = await crear(servidor(BASE()), { aplicar: false })();
  assert.deepEqual([r.cambiarian, r.aplicados, stock("1-9001")], [4, 0, 10]);
});

t("después pide sólo lo modificado, en hora argentina y con solape, y no toca el resto", async () => {
  let ahora = AHORA;
  const s = servidor(BASE());
  const paso = crear(s, { reloj: () => ahora });
  await paso();
  ahora += 15 * 60000;
  s.data = [art("9001", 99)];
  const r = await paso();
  assert.equal(r.completa, false);
  assert.equal(s.pedidos.at(-1).fechamodificacion, "2026-12-01 11:30:00");
  assert.deepEqual([stock("1-9001"), stock("1-9003")], [99, 33]);
});

t("sin novedades no hace nada", async () => {
  const s = servidor(BASE());
  const paso = crear(s);
  await paso();
  s.data = [];
  assert.deepEqual(await paso(), { completa: false, leidas: 0, omitidos: 0, cambiarian: 0, aplicados: 0, aCero: 0, noAvisados: [] });
});

t("vuelve a leer todo cada una hora", async () => {
  let ahora = AHORA;
  const s = servidor(BASE());
  const paso = crear(s, { reloj: () => ahora });
  await paso();
  const tipos = [];
  for (let i = 0; i < 9; i++) { ahora += 15 * 60000; tipos.push((await paso()).completa ? "T" : "p"); }
  assert.equal(tipos.join(""), "pppTpppTp");
});

t("un código repetido no se toca, tampoco si después viene uno solo", async () => {
  const s = servidor([...BASE(), art("09001", 0, { i: "b" })]);
  const paso = crear(s);
  await paso();
  assert.equal(stock("1-9001"), 10);
  s.data = [art("09001", 0, { i: "b" })];
  const r = await paso();
  assert.deepEqual([r.omitidos, stock("1-9001")], [1, 10]);
});

t("el mismo artículo en dos páginas no cuenta como repetido", async () => {
  await crear(servidor([...BASE(), art("9001", 12)]))();
  assert.equal(stock("1-9001"), 12);
});

t("sin dato de stock no lo baja a cero; un cero de verdad sí", async () => {
  const s = servidor(BASE());
  const paso = crear(s);
  await paso();
  s.data = [art("9001", null), art("9002", 0)];
  await paso();
  assert.deepEqual([stock("1-9001"), stock("1-9002")], [11, 0]);
});

t("frena con una base vieja, vacía, ajena o que dejaría casi todo en cero", async () => {
  const vieja = BASE().map((a) => ({ ...a, FECHAMODIFICACION: "2026-11-04 10:00:00" }));
  await assert.rejects(crear(servidor(vieja))(), /base de prueba/);
  await assert.rejects(crear(servidor([]))(), /no devolvió/);
  await assert.rejects(crear(servidor([art("otro", 1)]))(), /ningún código/);
  await assert.rejects(crear(servidor(BASE().map((a) => ({ ...a, STOCKREAL: 0 }))))(), /en cero 4 de 4/);
  assert.deepEqual([stock("1-9001"), stock("1-9004")], [10, 40]);
});

t("si una corrida falla, la siguiente vuelve a pedir desde el mismo punto", async () => {
  let ahora = AHORA;
  const s = servidor(BASE());
  const paso = crear(s, { reloj: () => ahora });
  await paso();
  const bien = s.llamar;
  s.llamar = async () => { throw new Error("caído"); };
  ahora += 15 * 60000;
  await assert.rejects(paso(), /caído/);
  s.llamar = bien;
  ahora += 15 * 60000;
  await paso();
  assert.equal(s.pedidos.at(-1).fechamodificacion, "2026-12-01 11:30:00");
});

t("apagada por defecto, y con un modo raro o sin credenciales tampoco arranca", () => {
  const cred = { FLEXXUS_API_URL: "http://x", FLEXXUS_USER: "u", FLEXXUS_PASS: "p" };
  for (const env of [{}, cred, { ...cred, FLEXXUS_SYNC_MODO: "si" }, { FLEXXUS_SYNC_MODO: "real" }, { ...cred, FLEXXUS_SYNC_EN: "2026-11-17 14:10" }]) {
    assert.ok(!job.startFlexxusStockJob(env));
  }
});

t("deja registrado el stock anterior, para poder volver atrás", async () => {
  await crear(servidor(BASE()))();
  const d = JSON.parse(db.prepare("SELECT detalle FROM flexxus_sync_log ORDER BY id DESC LIMIT 1").get().detalle);
  assert.deepEqual(d.antes.find((x) => x.code === "9001"), { productId: Number(ids["1-9001"]), code: "9001", antes: 10, despues: 11 });
});

t("un ingreso, un ajuste o una edición a mano en la app se corrigen en la vuelta siguiente", async () => {
  const s = servidor(BASE());
  const paso = crear(s);
  await paso();
  s.data = [];
  for (const n of [500, 1, 0]) {
    db.prepare("UPDATE Productos SET Stock = ? WHERE ProductID = ?").run(n, ids["1-9003"]);
    await paso();
    assert.equal(stock("1-9003"), 33);
  }
});

t("en modo prueba tampoco corrige lo cambiado a mano", async () => {
  const s = servidor(BASE());
  const paso = crear(s, { aplicar: false });
  await paso();
  s.data = [];
  db.prepare("UPDATE Productos SET Stock = 500 WHERE ProductID = ?").run(ids["1-9003"]);
  await paso();
  assert.equal(stock("1-9003"), 500);
});

t("sube y baja con Flexxus", async () => {
  const s = servidor(BASE());
  const paso = crear(s);
  await paso();
  for (const n of [500, 3, 0, 80]) {
    s.data = [art("9001", n)];
    await paso();
    assert.equal(stock("1-9001"), n);
  }
});

t("detecta lo que cambió en Flexxus sin cambiar la fecha", async () => {
  let ahora = AHORA;
  const s = servidor(BASE());
  const paso = crear(s, { reloj: () => ahora });
  await paso();
  ahora += 24 * 3600000;
  s.data = [art("9001", 11), art("9002", 5), art("9003", 7, { fecha: "2026-12-02 11:50:00" }), art("9004", 44)];
  assert.deepEqual((await paso()).noAvisados, ["9002"]);
});

t("avisa una sola vez cuando se cae y una cuando vuelve", async () => {
  const mails = [];
  const a = job.crearAviso({ para: "x@y", enviar: async (m) => mails.push(m.subject) });
  await a.bien();
  for (let i = 0; i < 3; i++) await a.falla("caído");
  assert.equal(mails.length, 0, "un corte corto no molesta");
  for (let i = 0; i < 5; i++) await a.falla("caído");
  await a.bien();
  await a.bien();
  assert.deepEqual(mails, ["Flexxus: el stock dejó de sincronizarse", "Flexxus: el stock volvió a sincronizarse"]);
});

t("sin correo configurado no manda nada, y si el mail falla no se cae", async () => {
  let n = 0;
  const sin = job.crearAviso({ para: "", enviar: async () => { n += 1; } });
  for (let i = 0; i < 6; i++) await sin.falla("x");
  assert.equal(n, 0);
  const roto = job.crearAviso({ para: "x@y", enviar: async () => { throw new Error("smtp"); } });
  for (let i = 0; i < 6; i++) await roto.falla("x");
});

t("si un código conocido pasa a estar repetido, deja de tocarse", async () => {
  let ahora = AHORA;
  const s = servidor(BASE());
  const paso = crear(s, { reloj: () => ahora });
  await paso();
  ahora += 24 * 3600000;
  s.data = [...BASE().map((a) => ({ ...a, FECHAMODIFICACION: "2026-12-02 09:00:00" })), art("09001", 0, { i: "b" })];
  db.prepare("UPDATE Productos SET Stock = 8 WHERE ProductID = ?").run(ids["1-9001"]);
  await paso();
  assert.equal(stock("1-9001"), 8);
});

t("un aviso de Flexxus fuerza leer todo aunque toque parcial", async () => {
  let ahora = AHORA;
  const s = servidor(BASE());
  const paso = crear(s, { reloj: () => ahora });
  await paso();
  ahora += 2 * 60000;
  s.data = [...BASE().slice(1), art("9001", 5, { fecha: "2026-11-30 09:00:00" })];   // transferencia sin fecha nueva
  const r = await paso({ forzarCompleta: true });
  assert.equal(r.completa, true);
  assert.equal(s.pedidos.at(-1).fechamodificacion, undefined);
  assert.equal(stock("1-9001"), 5);
});
