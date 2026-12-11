// Pendientes: liberar sólo una parte (el resto sigue pendiente) y el mail de
// "listo para retirar" en dos partes: lo que se retira y lo que queda.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = path.join(os.tmpdir(), `kz-pend-${process.pid}.db`);
const origen = path.resolve(import.meta.dirname, "../Kazaro.db");
const hayBase = fs.existsSync(origen);
if (hayBase) { fs.copyFileSync(origen, tmp); process.env.DB_PATH = tmp; }

const { db } = await import("../src/db.js");
const { default: deposito, armarMailListo } = await import("../src/routes/deposito.js");

after(() => { for (const ext of ["", "-wal", "-shm"]) { try { fs.unlinkSync(tmp + ext); } catch {} } });

const EMPRESA = 1;
const SIN_MAIL = 987654321; // empleado inexistente: no hay casilla, no sale ningún mail

function insumo(nombre, stock = 999) {
  return Number(db.prepare(`INSERT INTO Productos (ProductName, Precio, Stock, empresa_id, is_active) VALUES (?, 100, ?, ?, 1)`)
    .run(nombre, stock, EMPRESA).lastInsertRowid);
}

/** Pedido ya despachado, con lo pendiente de cada línea: [[productoId, cantidad, pendiente], …] */
function despachadoConPendiente(lineas) {
  const id = Number(db.prepare(`INSERT INTO Pedidos (EmpleadoID, Rol, Total, Status, empresa_id, pendiente_status)
    VALUES (?, 'supervisor', 0, 'closed', ?, 'open')`).run(SIN_MAIL, EMPRESA).lastInsertRowid);
  for (const [pid, cant, pend] of lineas) {
    db.prepare(`INSERT INTO PedidoItems (PedidoID, ProductoID, Nombre, Precio, Cantidad, Subtotal, cantidad_pendiente)
      VALUES (?, ?, (SELECT ProductName FROM Productos WHERE ProductID = ?), 100, ?, ?, ?)`).run(id, pid, pid, cant, cant * 100, pend);
  }
  return id;
}

async function accion(id, action, body = {}) {
  const handler = deposito.stack
    .find((l) => l.route?.path === "/orders/:id/pendiente/:action" && l.route.methods.put)
    .route.stack.at(-1).handle;
  const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(d) { this.body = d; return this; } };
  await handler({ params: { id: String(id), action }, query: {}, body, user: { empresaId: EMPRESA, roles: ["deposito"] } }, res);
  return res;
}

const ventana = { retiroFecha: "2099-01-10", retiroDesde: "08:00", retiroHasta: "12:00" };
const pend = (id) => db.prepare(`SELECT ProductoID AS pid, cantidad_pendiente AS p, pendiente_listo AS l FROM PedidoItems WHERE PedidoID = ? ORDER BY ProductoID`).all(id);
const stock = (pid) => db.prepare(`SELECT Stock FROM Productos WHERE ProductID = ?`).get(pid).Stock;

test("el mail separa lo que se retira de lo que quedó pendiente", () => {
  const m = armarMailListo({ nro: "0000123", empleadoNombre: "Ana", servicioNombre: "Hospital",
    retira: [{ code: "A1", name: "Lavandina", qty: 2, subtotal: 200 }], queda: [{ code: "B2", name: "Bolsas <negras>", qty: 4 }] });
  assert.match(m.text, /Lo que retirás ahora:[\s\S]*Lavandina  ×  2[\s\S]*Quedó pendiente[\s\S]*Bolsas <negras>  ×  4/);
  assert.match(m.html, /Lo que retirás ahora[\s\S]*Quedó pendiente/);
  assert.ok(m.html.includes("Bolsas &lt;negras&gt;"), "el nombre va escapado en el HTML");
  assert.equal(m.subject, "PEDIDO #0000123 LISTO PARA RETIRAR — Hospital");

  const sinResto = armarMailListo({ nro: "1", empleadoNombre: "Ana", esPendiente: true, retira: [{ name: "X", qty: 1 }] });
  assert.ok(!sinResto.text.includes("Quedó pendiente"));
  assert.match(sinResto.subject, /^PENDIENTE DEL PEDIDO #1/);
});

test("libera 2 de 4 insumos pendientes: al retirar baja sólo eso y el resto vuelve a pendientes", async (t) => {
  if (!hayBase) return t.skip("sin base local");
  const [a, b, c, d] = ["A", "B", "C", "D"].map((n) => insumo(`Pend parcial ${n} ${Date.now()}`));
  const id = despachadoConPendiente([[a, 10, 5], [b, 10, 5], [c, 10, 5], [d, 10, 5]]);

  const r = await accion(id, "close", { ...ventana, items: [
    { productoId: a, cantidad: 5 }, { productoId: b, cantidad: 3 }, { productoId: c, cantidad: 0 }, { productoId: d, cantidad: 0 },
  ] });
  assert.equal(r.statusCode, 200, JSON.stringify(r.body));
  assert.equal(r.body.quedaPendiente, 12);
  const avisos = db.prepare(`SELECT titulo FROM notifications WHERE empleado_id = ? ORDER BY rowid DESC LIMIT 1`).get(SIN_MAIL);
  assert.match(avisos.titulo, /Pendiente del pedido .* listo para retiro/);

  const antes = stock(a);
  const p = await accion(id, "pickup");
  assert.equal(p.statusCode, 200, JSON.stringify(p.body));
  assert.equal(p.body.estado, "parcial");
  assert.equal(stock(a), antes - 5);
  assert.deepEqual(pend(id).map((x) => [x.p, x.l]), [[0, 0], [2, 0], [5, 0], [5, 0]]);
  const cab = db.prepare(`SELECT pendiente_status s, pendiente_retiro_at r FROM Pedidos WHERE PedidoID = ?`).get(id);
  assert.deepEqual([cab.s, cab.r], ["open", null]);

  // La segunda entrega, sin elegir: sale todo lo que quedaba.
  assert.equal((await accion(id, "close", ventana)).statusCode, 200);
  const fin = await accion(id, "pickup");
  assert.equal(fin.body.estado, "retirado");
  assert.ok(pend(id).every((x) => x.p === 0));
});

test("no deja liberar más de lo pendiente ni nada", async (t) => {
  if (!hayBase) return t.skip("sin base local");
  const a = insumo(`Pend tope ${Date.now()}`);
  const id = despachadoConPendiente([[a, 10, 4]]);
  assert.equal((await accion(id, "close", { ...ventana, items: [{ productoId: a, cantidad: 5 }] })).statusCode, 400);
  assert.equal((await accion(id, "close", { ...ventana, items: [{ productoId: a, cantidad: 0 }] })).statusCode, 400);
  assert.equal(db.prepare(`SELECT pendiente_status s FROM Pedidos WHERE PedidoID = ?`).get(id).s, "open");
});
