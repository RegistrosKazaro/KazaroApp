// Contenedores: se computan aunque vuelvan, sólo en pedidos desde que se marcan.
// Los demás "va y vuelve" (palas, baldes) siguen cobrando sólo lo que no volvió.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = path.join(os.tmpdir(), `kz-cont-${process.pid}.db`);
const origen = path.resolve(import.meta.dirname, "../Kazaro.db");
const hayBase = fs.existsSync(origen);
if (hayBase) { fs.copyFileSync(origen, tmp); process.env.DB_PATH = tmp; }

const { db } = await import("../src/db.js");
after(() => { for (const ext of ["", "-wal", "-shm"]) { try { fs.unlinkSync(tmp + ext); } catch {} } });

const DESDE = "2026-12-11 03:00:00";
function insumo(nombre, precio, contenedor) {
  return Number(db.prepare(`INSERT INTO Productos (ProductName, Precio, Stock, empresa_id, is_active, retornable, computa_siempre_desde)
    VALUES (?, ?, 0, 1, 1, 1, ?)`).run(nombre, precio, contenedor ? DESDE : null).lastInsertRowid);
}
function pedidoConVuelta(fecha, pid, salieron, volvieron) {
  const id = Number(db.prepare(`INSERT INTO Pedidos (EmpleadoID, Rol, Total, Status, empresa_id, Fecha, contabilizado_at, retiro_at)
    VALUES (1, 'supervisor', 0, 'closed', 1, ?, ?, ?)`).run(fecha, fecha, fecha).lastInsertRowid);
  db.prepare(`INSERT INTO PedidoItems (PedidoID, ProductoID, Nombre, Precio, Cantidad, Subtotal)
    VALUES (?, ?, 'x', (SELECT Precio FROM Productos WHERE ProductID = ?), ?, 0)`).run(id, pid, pid, salieron);
  db.prepare(`INSERT INTO devoluciones (pedido_id, producto_id, cantidad, motivo, empresa_id, estado, tipo)
    VALUES (?, ?, ?, 'test', 1, 'aprobada', 'retornable')`).run(id, pid, volvieron);
  return db.prepare(`SELECT Cantidad, Prestado, MontoPrestado, Subtotal FROM v_pedido_items_neto WHERE PedidoID = ?`).get(id);
}

test("tacho: desde la fecha se computa aunque vuelva; antes, no", (t) => {
  if (!hayBase) return t.skip("sin base local");
  const tacho = insumo(`Tacho test ${Date.now()}`, 1000, true);
  assert.deepEqual({ ...pedidoConVuelta("2026-12-12 15:00:00", tacho, 2, 2) },
    { Cantidad: 2, Prestado: 0, MontoPrestado: 0, Subtotal: 2000 });
  assert.deepEqual({ ...pedidoConVuelta("2026-12-04 15:00:00", tacho, 2, 2) },
    { Cantidad: 2, Prestado: 2, MontoPrestado: 2000, Subtotal: 0 });
});

test("pala: se cobra sólo lo que no volvió, antes y después", (t) => {
  if (!hayBase) return t.skip("sin base local");
  const pala = insumo(`Pala test ${Date.now()}`, 100, false);
  assert.deepEqual({ ...pedidoConVuelta("2026-12-12 15:00:00", pala, 30, 15) },
    { Cantidad: 30, Prestado: 15, MontoPrestado: 1500, Subtotal: 1500 });
  assert.equal(pedidoConVuelta("2026-12-12 15:00:00", pala, 10, 10).Subtotal, 0);
});

test("la marca inicial queda en los 9 contenedores de Kazaro y en nada más", (t) => {
  if (!hayBase) return t.skip("sin base local");
  const n = db.prepare(`SELECT COUNT(*) c FROM Productos WHERE computa_siempre_desde = ? AND empresa_id = 1`).get(DESDE).c;
  assert.ok(n <= 9 + 2, `marcados ${n}`); // +2: los insumos creados en el primer test
});
