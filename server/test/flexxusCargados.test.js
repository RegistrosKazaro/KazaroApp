// Control de lo cargado en Flexxus (01/12/2026). Se simula Flexxus con un número
// que sólo baja o sube cuando "alguien lo carga", y se exige que el stock de la
// app sea SIEMPRE el físico, en cualquier orden de retirar / cargar / tildar.
import { test, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = path.join(os.tmpdir(), `kz_cargados_${Date.now()}.db`);
const origen = path.resolve(import.meta.dirname, "../Kazaro.db");
const hayBase = fs.existsSync(origen);
const CORTE = "2026-12-01 11:00:00", ANTES = "2026-11-30 12:00:00", DESPUES = "2026-12-02 12:00:00";
let db, c, job, prod, serv;

before(async () => {
  if (!hayBase) return;
  fs.copyFileSync(origen, tmp);
  process.env.DB_PATH = tmp;
  process.env.FLEXXUS_SYNC_CORTE = "2026-12-01 08:00";
  ({ db } = await import("../src/db.js"));
  c = await import("../src/integrations/flexxusCargados.js");
  job = await import("../src/utils/flexxusStockJob.js");
  c.ensureTablasCargados(db);
  db.prepare("UPDATE Productos SET is_active = 0, stock_remanente = 0").run();
  serv = Number(db.prepare("INSERT INTO Servicios (ServicioNombre, empresa_id) VALUES ('FXCAR',1)").run().lastInsertRowid);
});
after(() => {
  delete process.env.FLEXXUS_SYNC_CORTE;
  try { db?.close(); } catch {}
  for (const e of ["", "-wal", "-shm"]) { try { fs.unlinkSync(tmp + e); } catch {} }
});
beforeEach(() => {
  if (!hayBase) return;
  for (const t of ["flexxus_cargado", "flexxus_stock", "pedido_despacho_items", "pedido_despacho", "devoluciones", "PedidoItems", "Pedidos"]) db.prepare(`DELETE FROM ${t}`).run();
  db.prepare("DELETE FROM Productos WHERE ProductName LIKE 'FXCAR%'").run();
  const cat = db.prepare("SELECT CategoriaID id FROM Categorias WHERE lower(CategoriaNombre) NOT LIKE '%uniforme%' LIMIT 1").get()?.id ?? 1;
  prod = Number(db.prepare("INSERT INTO Productos (ProductName, Code, Stock, Precio, CategoriaID, empresa_id, is_active) VALUES ('FXCAR','8801',100,0,?,1,1)").run(cat).lastInsertRowid);
});

const t = (n, fn) => test(n, { skip: !hayBase }, fn);
const ajuste = () => c.ajustesPorProducto(db, CORTE).get(prod) ?? 0;
const estado = (k) => c.estadosDeCarga(db, CORTE).get(k);
const tildar = (k, si = true) => c.marcarCargado(db, CORTE, k, si, "ana");
function pedido({ n = 30, cont = null, estado: st = "closed", desp = null, servicio = serv, empresa = 1, fecha = ANTES, rol = "supervisor" } = {}) {
  const id = Number(db.prepare("INSERT INTO Pedidos (EmpleadoID, Rol, Total, empresa_id, Status, ServicioID, Fecha, contabilizado_at) VALUES (1,?,0,?,?,?,?,?)")
    .run(rol, empresa, st, servicio, fecha, cont).lastInsertRowid);
  db.prepare("INSERT INTO PedidoItems (PedidoID, ProductoID, Nombre, Precio, Cantidad, Subtotal) VALUES (?,?,'FXCAR',0,?,0)").run(id, prod, n);
  if (desp) despachar(id, n, desp);
  return id;
}
function despachar(id, n, f, numero = 1) {
  db.prepare("INSERT OR IGNORE INTO pedido_despacho (pedido_id, fecha_despacho, servicio_id, empleado_id, empresa_id, total) VALUES (?,?,?,1,1,0)").run(id, f, serv);
  db.prepare("INSERT INTO pedido_despacho_items (pedido_id, numero, producto_id, nombre, precio, cantidad, subtotal, fecha_despacho) VALUES (?,?,?,'FXCAR',0,?,0,?)").run(id, numero, prod, n, f);
}
const devolver = (id, n, tipo = "no_usado", f = DESPUES) =>
  db.prepare("INSERT INTO devoluciones (pedido_id, producto_id, cantidad, empresa_id, estado, tipo, fecha_resolucion) VALUES (?,?,?,1,'aprobada',?,?)").run(id, prod, n, tipo, f);

t("retirado y sin cargar: se resta; al tildarlo, deja de restarse", () => {
  const id = pedido({ cont: DESPUES, desp: DESPUES });
  assert.deepEqual([ajuste(), estado(`d${id}`)], [30, "no"]);
  tildar(`d${id}`);
  assert.deepEqual([ajuste(), estado(`d${id}`)], [0, "si"]);
  tildar(`d${id}`, false);
  assert.equal(ajuste(), 30);
});

t("cargado en Flexxus antes de retirarlo: la app todavía no descontó", () => {
  const id = pedido({ desp: DESPUES });
  assert.equal(ajuste(), 0);
  tildar(`d${id}`);
  assert.equal(ajuste(), -30);
  db.prepare("UPDATE Pedidos SET contabilizado_at = ? WHERE PedidoID = ?").run(DESPUES, id);
  assert.equal(ajuste(), 0);
});

t("administrativo: descuenta al crearse aunque no haya movimiento, aun si es de antes del corte", () => {
  pedido({ cont: ANTES, estado: "open", rol: "administrativo" });
  assert.equal(ajuste(), 30);
});

t("lo retirado y despachado antes del corte ya está conciliado", () => {
  const id = pedido({ cont: ANTES, desp: ANTES });
  assert.deepEqual([ajuste(), estado(`d${id}`)], [0, undefined]);
  assert.equal(tildar(`d${id}`).ok, false);
});

t("un pedido antiguo, cerrado y sin movimiento, no cuenta", () => {
  pedido({ cont: ANTES, estado: "closed" });
  assert.equal(ajuste(), 0);
});

t("listo antes del corte y retirado después: se controla", () => {
  const id = pedido({ cont: DESPUES, desp: ANTES });
  assert.deepEqual([ajuste(), estado(`d${id}`)], [30, "no"]);
});

t("viejo con una entrega nueva: sólo cuenta la nueva", () => {
  const id = pedido({ n: 50, cont: ANTES, desp: ANTES });
  despachar(id, 7, DESPUES, 2);
  assert.equal(ajuste(), 7);
  tildar(`d${id}`);
  assert.equal(ajuste(), 0);
});

t("una entrega nueva después de tildar avisa que cambió", () => {
  const id = pedido({ n: 37, cont: DESPUES });
  despachar(id, 30, DESPUES);
  tildar(`d${id}`);
  despachar(id, 7, DESPUES, 2);
  assert.deepEqual([estado(`d${id}`), ajuste()], ["cambio", 7]);
  tildar(`d${id}`);
  assert.deepEqual([estado(`d${id}`), ajuste()], ["si", 0]);
});

t("devolución: suma hasta que se carga, y es un movimiento aparte", () => {
  const id = pedido({ cont: DESPUES, desp: DESPUES });
  tildar(`d${id}`);
  devolver(id, 10);
  assert.deepEqual([ajuste(), estado(`v${id}`)], [-10, "no"]);
  tildar(`v${id}`);
  assert.equal(ajuste(), 0);
});

t("devolución de un pedido viejo, hecha después del corte", () => {
  const id = pedido({ cont: ANTES, desp: ANTES });
  devolver(id, 5, "no_usado", ANTES);
  devolver(id, 4);
  assert.equal(ajuste(), -4);
});

t("lo que va a remanentes no se puede pedir, esté o no cargado", () => {
  const id = pedido({ cont: DESPUES, desp: DESPUES });
  tildar(`d${id}`);
  devolver(id, 6, "usado");
  db.prepare("UPDATE Productos SET stock_remanente = 6 WHERE ProductID = ?").run(prod);
  assert.equal(ajuste(), 0, "sin cargar: Flexxus no lo tiene");
  tildar(`v${id}`);
  assert.equal(ajuste(), 6, "cargado: Flexxus lo cuenta, la app no");
});

t("no cuentan los pendientes, los borrados, los no confirmados, Pazar ni los depósitos de afuera", () => {
  const id = pedido({ n: 30, cont: DESPUES, desp: null });
  db.prepare("UPDATE PedidoItems SET cantidad_pendiente = 12 WHERE PedidoID = ?").run(id);
  assert.equal(ajuste(), 18);
  db.prepare("UPDATE Pedidos SET deleted_at = ? WHERE PedidoID = ?").run(DESPUES, id);
  pedido({ estado: "revision_deposito" });
  pedido({ cont: DESPUES, empresa: 2 });
  assert.equal(ajuste(), 0);
  db.exec("CREATE TABLE IF NOT EXISTS warehouse_services (warehouse_id INTEGER, service_id TEXT)");
  db.prepare("INSERT INTO warehouse_services (warehouse_id, service_id) VALUES (1, ?)").run(String(serv));
  pedido({ cont: DESPUES, desp: DESPUES });
  db.prepare("INSERT OR IGNORE INTO servicios_maralim (service_id) VALUES (777001)").run();
  pedido({ cont: DESPUES, servicio: 777001 });
  assert.equal(ajuste(), 0);
  db.prepare("DELETE FROM warehouse_services WHERE service_id = ?").run(String(serv));
});

t("borrar un pedido ya cargado no infla el stock", () => {
  const id = pedido({ cont: DESPUES, desp: DESPUES });
  tildar(`d${id}`);
  db.prepare("UPDATE Pedidos SET deleted_at = ? WHERE PedidoID = ?").run(DESPUES, id);
  assert.equal(ajuste(), 0);
});

t("la fecha de corte se lee en hora argentina", () => {
  assert.equal(c.corteUtc({ FLEXXUS_SYNC_CORTE: "2026-12-10 08:00" }), "2026-12-10 11:00:00");
  for (const v of [undefined, "", "mañana", "2026-13-45 08:00"]) assert.equal(c.corteUtc({ FLEXXUS_SYNC_CORTE: v }), null);
});

t("sin fecha de corte el modo real no arranca", () => {
  const cred = { FLEXXUS_API_URL: "http://x", FLEXXUS_USER: "u", FLEXXUS_PASS: "p", FLEXXUS_SYNC_MODO: "real" };
  assert.ok(!job.startFlexxusStockJob(cred));
});

/* ---- De punta a punta, con un Flexxus de mentira ---- */
const AHORA = Date.parse("2026-12-03T15:00:00Z");
function mundo(f = 100) {
  const s = { f, modificado: true };
  const cliente = { llamar: async (ruta) => {
    const parcial = ruta.includes("fechamodificacion");
    const data = parcial && !s.modificado ? [] : [{ CODIGOARTICULO: "1", CODIGOPARTICULAR: "8801", STOCKREAL: s.f, FECHAMODIFICACION: "2026-12-03 10:00:00" }];
    s.modificado = false;
    return { data, count: data.length };
  } };
  const paso = job.crearSincronizacion({ cliente, aplicar: true, reloj: () => AHORA });
  const stock = () => db.prepare("SELECT Stock s FROM Productos WHERE ProductID = ?").get(prod).s;
  const poner = (n) => db.prepare("UPDATE Productos SET Stock = Stock + ? WHERE ProductID = ?").run(n, prod);
  return { paso, stock, poner, cargar: (n) => { s.f += n; s.modificado = true; } };
}
const retirar = (m, id) => { db.prepare("UPDATE Pedidos SET contabilizado_at = ? WHERE PedidoID = ?").run(DESPUES, id); m.poner(-30); };

t("el ejemplo del usuario: se retiran 30 y Flexxus todavía dice 100", async () => {
  const m = mundo();
  await m.paso();
  const id = pedido({ desp: DESPUES });
  retirar(m, id);
  m.cargar(0); // Flexxus toca el artículo por otra cosa
  await m.paso();
  assert.equal(m.stock(), 70);
});

t("en cualquier orden de retirar, cargar y tildar, termina en lo físico", async () => {
  for (const orden of [["r", "c", "t"], ["c", "t", "r"], ["c", "r", "t"]]) {
    db.prepare("DELETE FROM flexxus_cargado").run(); db.prepare("DELETE FROM flexxus_stock").run();
    db.prepare("DELETE FROM pedido_despacho_items").run(); db.prepare("DELETE FROM pedido_despacho").run(); db.prepare("DELETE FROM Pedidos").run();
    db.prepare("UPDATE Productos SET Stock = 100 WHERE ProductID = ?").run(prod);
    const m = mundo();
    await m.paso();
    const id = pedido({ desp: DESPUES });
    for (const x of orden) {
      if (x === "r") retirar(m, id);
      if (x === "c") m.cargar(-30);
      if (x === "t") tildar(`d${id}`);
      await m.paso();
    }
    await m.paso();
    assert.equal(m.stock(), 70, orden.join(" → "));
  }
});

t("tildar corrige el stock aunque Flexxus no vuelva a mandar el artículo", async () => {
  const m = mundo();
  const id = pedido({ cont: DESPUES, desp: DESPUES });
  m.poner(-30);
  m.cargar(-30);
  await m.paso();
  assert.equal(m.stock(), 40, "sin tildar resta de más, nunca de menos");
  tildar(`d${id}`);
  await m.paso();
  assert.equal(m.stock(), 70);
});

t("nunca queda negativo", async () => {
  const m = mundo(10);
  pedido({ cont: DESPUES, desp: DESPUES });
  pedido({ cont: DESPUES, desp: DESPUES });
  db.prepare("UPDATE Productos SET Stock = 0 WHERE ProductID = ?").run(prod);
  await m.paso();
  assert.equal(m.stock(), 0);
});

t("si alguien lo pone a mano en lo que dice Flexxus, se le vuelve a restar lo no cargado", async () => {
  const m = mundo();
  pedido({ cont: DESPUES, desp: DESPUES });
  await m.paso();
  assert.equal(m.stock(), 70);
  m.poner(30);
  await m.paso();
  assert.equal(m.stock(), 70);
});
