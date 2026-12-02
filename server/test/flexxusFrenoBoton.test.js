// El botón "Traer de Flexxus" no puede aplicar datos viejos (02/12/2026): hoy
// apunta a la base de prueba, una copia de septiembre, y pisaría el stock real.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = path.join(os.tmpdir(), `kz_freno_${Date.now()}.db`);
const origen = path.resolve(import.meta.dirname, "../Kazaro.db");
const op = { skip: !fs.existsSync(origen) };
let db, router, fetchOriginal, codigo, id;

const hora = (dias) => new Date(Date.now() - 3 * 3600e3 - dias * 864e5).toISOString().slice(0, 19).replace("T", " ");

before(async () => {
  if (op.skip) return;
  fs.copyFileSync(origen, tmp);
  Object.assign(process.env, { DB_PATH: tmp, FLEXXUS_API_URL: "http://flexxus.test/v5", FLEXXUS_USER: "u", FLEXXUS_PASS: "p" });
  ({ db } = await import("../src/db.js"));
  ({ default: router } = await import("../src/routes/admin.js"));
  codigo = `FR${Date.now()}`.slice(-10);
  id = Number(db.prepare("INSERT INTO Productos (ProductName, Precio, Stock, empresa_id, is_active, Code) VALUES ('FRENO', 1, 50, 1, 1, ?)").run(codigo).lastInsertRowid);
  fetchOriginal = globalThis.fetch;
});
after(() => {
  globalThis.fetch = fetchOriginal;
  try { db?.close(); } catch {}
  for (const e of ["", "-wal", "-shm"]) { try { fs.unlinkSync(tmp + e); } catch {} }
});

function flexxusCon(modificado) {
  globalThis.fetch = async (url) => {
    const cuerpo = String(url).includes("/auth/login")
      ? { token: "t" }
      : { data: [{ CODIGOARTICULO: "X", CODIGOPARTICULAR: codigo, STOCKREAL: 7, FECHAMODIFICACION: modificado }], count: 1 };
    return new Response(JSON.stringify(cuerpo), { status: 200 });
  };
}

async function boton(aplicar) {
  const capa = router.stack.find((l) => l.route?.path === "/flexxus/stock/api");
  let estado = 200, cuerpo;
  const res = { status: (s) => { estado = s; return res; }, json: (x) => { cuerpo = x; return res; } };
  await capa.route.stack.at(-1).handle({ query: aplicar ? { aplicar: "1" } : {}, user: { empresaId: 1 } }, res);
  return { estado, cuerpo };
}

const stock = () => db.prepare("SELECT Stock FROM Productos WHERE ProductID = ?").pluck().get(id);

test("con datos de hace un mes: deja mirar, no deja aplicar", op, async () => {
  flexxusCon(hora(30));
  const mirar = await boton(false);
  assert.equal(mirar.estado, 200);
  assert.equal(mirar.cuerpo.aplicado, false);
  const aplicar = await boton(true);
  assert.equal(aplicar.estado, 409);
  assert.match(aplicar.cuerpo.error, /base de prueba/);
  assert.equal(stock(), 50, "el stock no se tocó");
});

test("con datos de hoy aplica como siempre", op, async () => {
  flexxusCon(hora(0));
  const r = await boton(true);
  assert.equal(r.estado, 200);
  assert.equal(r.cuerpo.aplicado, true);
  assert.equal(stock(), 7);
  const h = db.prepare("SELECT tipo, valor_anterior, valor_nuevo, usuario FROM ProductoHistorial WHERE product_id = ? ORDER BY id DESC").get(String(id));
  assert.deepEqual({ ...h }, { tipo: "flexxus", valor_anterior: 50, valor_nuevo: 7, usuario: "sincronización Flexxus" }, "queda en el Historial");
});
