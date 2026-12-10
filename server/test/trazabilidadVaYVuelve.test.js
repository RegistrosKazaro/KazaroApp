// Trazabilidad (10/12/2026): el equipamiento que va y vuelve (tachos) no se veía
// y el neto lo daba como si se hubiera quedado en el servicio (pedido 1825).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = path.join(os.tmpdir(), `kz_traza_${Date.now()}.db`);
const origen = path.resolve(import.meta.dirname, "../Kazaro.db");
const op = { skip: !fs.existsSync(origen) };
let db, server, base, token, pedido, tacho, bolsa;

before(async () => {
  if (op.skip) return;
  fs.copyFileSync(origen, tmp);
  Object.assign(process.env, { DB_PATH: tmp, JWT_SECRET: "secreto-de-prueba-largo-123456", MAIL_DISABLE: "1" });
  ({ db } = await import("../src/db.js"));
  const express = (await import("express")).default;
  const { signToken } = await import("../src/middleware/auth.js");
  const { default: depositoRoutes } = await import("../src/routes/deposito.js");
  const app = express();
  app.use(express.json());
  app.use("/deposito", depositoRoutes);
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}/deposito`;
  const emp = Number(db.prepare("INSERT INTO Empleados (Nombre, Apellido, Email, is_active, username, empresa_id) VALUES ('T','T','',1,?,1)").run(`traza_${Date.now()}`).lastInsertRowid);
  db.prepare("INSERT INTO Roles_Empleados (EmpleadoID, RolID) VALUES (?, 5)").run(emp);
  token = signToken(emp, 1);
  const prod = (n, ret) => Number(db.prepare("INSERT INTO Productos (ProductName, Precio, Stock, empresa_id, is_active, retornable) VALUES (?, 100, 50, 1, 1, ?)").run(n, ret).lastInsertRowid);
  tacho = prod("TACHO TEST", 1);
  bolsa = prod("BOLSA TEST", 0);
  pedido = Number(db.prepare("INSERT INTO Pedidos (EmpleadoID, Fecha, Status, empresa_id, Total) VALUES (?, '2026-11-16 19:34:00', 'closed', 1, 0)").run(emp).lastInsertRowid);
  const item = db.prepare("INSERT INTO PedidoItems (PedidoID, ProductoID, Nombre, Codigo, Precio, Cantidad, cantidad_original) VALUES (?, ?, ?, '', 100, 2, ?)");
  item.run(pedido, tacho, "TACHO TEST", 1);
  item.run(pedido, bolsa, "BOLSA TEST", 2);
  const dev = db.prepare("INSERT INTO devoluciones (pedido_id, producto_id, cantidad, empresa_id, estado, tipo) VALUES (?, ?, 1, 1, 'aprobada', ?)");
  dev.run(pedido, tacho, "retornable");
  dev.run(pedido, bolsa, "no_usado");
});
after(() => {
  server?.close();
  try { db?.close(); } catch {}
  for (const e of ["", "-wal", "-shm"]) { try { fs.unlinkSync(tmp + e); } catch {} }
});

test("salieron 2 tachos y volvió 1 (va y vuelve): Volvió 1, Quedó 1; la bolsa devuelta sigue en Devol.", op, async () => {
  const r = await (await fetch(`${base}/trazabilidad?desde=2026-11-16&hasta=2026-11-16`, { headers: { Authorization: `Bearer ${token}` } })).json();
  const p = r.pedidos.find((x) => x.id === pedido);
  const t = p.items.find((i) => i.productId === tacho);
  const b = p.items.find((i) => i.productId === bolsa);
  assert.deepEqual({ entregado: t.entregado, devuelto: t.devuelto, volvio: t.volvio, neto: t.neto }, { entregado: 2, devuelto: 0, volvio: 1, neto: 1 });
  assert.deepEqual({ devuelto: b.devuelto, volvio: b.volvio, neto: b.neto }, { devuelto: 1, volvio: 0, neto: 1 });
  assert.equal(p.totales.monto, 200, "el valor es sólo lo que quedó: 1 tacho + 1 bolsa");
  assert.equal(p.tieneDevolucion, true);
});
