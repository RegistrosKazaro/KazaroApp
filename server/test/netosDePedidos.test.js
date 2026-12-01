// netosDePedidos hace en una pasada lo que antes se pedía pedido por pedido:
// tiene que dar exactamente lo mismo que las vistas.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = path.join(os.tmpdir(), `kz_netos_${Date.now()}.db`);
const origen = path.resolve(import.meta.dirname, "../Kazaro.db");
const hayBase = fs.existsSync(origen);
let db, netosDePedidos, a, b;

before(async () => {
  if (!hayBase) return;
  fs.copyFileSync(origen, tmp);
  process.env.DB_PATH = tmp;
  ({ db, netosDePedidos } = await import("../src/db.js"));
  const prod = (n) => Number(db.prepare("INSERT INTO Productos (ProductName, Precio, Stock, empresa_id, is_active) VALUES (?,10,0,1,1)").run(n).lastInsertRowid);
  const pedido = () => Number(db.prepare("INSERT INTO Pedidos (EmpleadoID, Rol, Total, empresa_id, Status) VALUES (1,'supervisor',0,1,'closed')").run().lastInsertRowid);
  const item = (p, i, n, precio, pend = 0) => db.prepare("INSERT INTO PedidoItems (PedidoID, ProductoID, Nombre, Precio, Cantidad, Subtotal, cantidad_pendiente) VALUES (?,?,?,?,?,?,?)").run(p, i, `N${i}`, precio, n, n * precio, pend);
  const dev = (p, i, n, tipo) => db.prepare("INSERT INTO devoluciones (pedido_id, producto_id, cantidad, empresa_id, estado, tipo) VALUES (?,?,?,1,'aprobada',?)").run(p, i, n, tipo);
  const [x, y, z] = ["NX", "NY", "NZ"].map(prod);
  a = pedido(); item(a, x, 100, 12.5, 20); item(a, y, 10, 300); item(a, z, 7, 3.33);
  dev(a, x, 30, "no_usado"); dev(a, y, 10, "retornable"); dev(a, z, 2, "usado");
  b = pedido(); item(b, x, 4, 9.99); item(b, x, 6, 9.99);
  db.prepare("INSERT INTO pedido_item_control (pedido_id, producto_id) VALUES (?,?)").run(b, x);
});
after(() => { try { db?.close(); } catch {} for (const e of ["", "-wal", "-shm"]) { try { fs.unlinkSync(tmp + e); } catch {} } });

test("da lo mismo que las vistas, pedido por pedido", { skip: !hayBase }, () => {
  const ids = db.prepare("SELECT PedidoID FROM Pedidos").pluck().all();
  const netos = netosDePedidos(ids);
  for (const id of ids) {
    const v = db.prepare("SELECT MontoDevuelto m, TotalNeto t FROM v_pedidos_neto WHERE PedidoID = ?").get(id);
    const n = netos.get(Number(id));
    assert.ok(Math.abs(n.montoDevuelto - v.m) < 0.005 && Math.abs(n.totalNeto - v.t) < 0.005, `pedido ${id}`);
    assert.equal(n.items.length, db.prepare("SELECT COUNT(*) FROM v_pedido_items_neto WHERE PedidoID = ?").pluck().get(id));
  }
  assert.equal(netos.get(a).montoDevuelto, 375, "sólo lo no usado descuenta");
  assert.deepEqual(netos.get(b).items.map((i) => [i.cantidad, i.controlado]), [[10, 1]]);
});

test("no mezcla pedidos, y sin pedidos o con uno sin ítems no falla", { skip: !hayBase }, () => {
  assert.deepEqual([...netosDePedidos([b]).keys()], [b]);
  assert.equal(netosDePedidos([]).size, 0);
  assert.deepEqual(netosDePedidos([987654321]).get(987654321), { items: [], montoDevuelto: 0, totalNeto: 0 });
});
