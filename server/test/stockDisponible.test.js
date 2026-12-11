// Stock disponible: real − lo pedido que todavía no salió. "Por confirmar" va aparte.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = path.join(os.tmpdir(), `kz-disp-${process.pid}.db`);
const origen = path.resolve(import.meta.dirname, "../Kazaro.db");
const hayBase = fs.existsSync(origen);
if (hayBase) { fs.copyFileSync(origen, tmp); process.env.DB_PATH = tmp; }

const { db } = await import("../src/db.js");
const { stockDisponible, pedidosDeInsumo } = await import("../src/stockDisponible.js");

after(() => { for (const ext of ["", "-wal", "-shm"]) { try { fs.unlinkSync(tmp + ext); } catch {} } });

function pedido(empresaId, status, contabilizado, lineas, borrado = false) {
  const id = Number(db.prepare(`INSERT INTO Pedidos (EmpleadoID, Rol, Total, Status, empresa_id, contabilizado_at, deleted_at)
    VALUES (1, 'supervisor', 0, ?, ?, ?, ?)`).run(status, empresaId, contabilizado ? "2026-12-01 10:00:00" : null,
    borrado ? "2026-12-02 10:00:00" : null).lastInsertRowid);
  for (const [pid, cant, pend = 0] of lineas) {
    db.prepare(`INSERT INTO PedidoItems (PedidoID, ProductoID, Nombre, Precio, Cantidad, Subtotal, cantidad_pendiente)
      VALUES (?, ?, 'x', 1, ?, ?, ?)`).run(id, pid, cant, cant, pend);
  }
  return id;
}

test("resta lo que no salió y deja aparte lo que está por confirmar", (t) => {
  if (!hayBase) return t.skip("sin base local");
  const pid = Number(db.prepare(`INSERT INTO Productos (ProductName, Precio, Stock, empresa_id, is_active) VALUES (?, 1, 100, 1, 1)`)
    .run(`Disp ${Date.now()}`).lastInsertRowid);
  pedido(1, "preparing", false, [[pid, 30, 5]]);        // sin retirar: compromete todo (30)
  pedido(1, "closed", true, [[pid, 20, 4]]);            // retirado con pendiente: compromete 4
  pedido(1, "closed", true, [[pid, 50, 0]]);            // retirado sin pendiente: nada
  pedido(1, "revision_deposito", false, [[pid, 7]]);    // por confirmar: aparte
  pedido(1, "open", false, [[pid, 99]], true);          // borrado: nada
  pedido(2, "open", false, [[pid, 11]]);                // otra empresa: nada

  const r = stockDisponible(db, { empresaId: 1 }).find((x) => x.productoId === pid);
  assert.deepEqual([r.stock, r.comprometido, r.porConfirmar, r.disponible, r.pedidos], [100, 34, 7, 66, 3]);
  assert.equal(stockDisponible(db, { empresaId: 2 }).some((x) => x.productoId === pid), false);

  const det = pedidosDeInsumo(db, { empresaId: 1, productoId: pid });
  assert.deepEqual(det.map((d) => [d.status, d.comprometido, d.porConfirmar]),
    [["preparing", 30, 0], ["closed", 4, 0], ["revision_deposito", 0, 7]]);
});
