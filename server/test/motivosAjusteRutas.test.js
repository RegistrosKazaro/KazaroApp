// Parte 1 de la réplica de Flexxus (09/12/2026): cambiar el stock a mano exige motivo
// y el motivo queda en el Historial.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = path.join(os.tmpdir(), `kz_motivos_${Date.now()}.db`);
const origen = path.resolve(import.meta.dirname, "../Kazaro.db");
const op = { skip: !fs.existsSync(origen) };
let db, server, base, token, id;

before(async () => {
  if (op.skip) return;
  fs.copyFileSync(origen, tmp);
  Object.assign(process.env, { DB_PATH: tmp, JWT_SECRET: "secreto-de-prueba-largo-123456", MAIL_DISABLE: "1" });
  ({ db } = await import("../src/db.js"));
  const express = (await import("express")).default;
  const { signToken } = await import("../src/middleware/auth.js");
  const { default: adminRoutes } = await import("../src/routes/admin.js");
  const app = express();
  app.use(express.json());
  app.use("/admin", adminRoutes);
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}/admin`;
  const emp = Number(db.prepare("INSERT INTO Empleados (Nombre, Apellido, Email, is_active, username, empresa_id) VALUES ('T','T','',1,?,1)").run(`motivos_${Date.now()}`).lastInsertRowid);
  db.prepare("INSERT INTO Roles_Empleados (EmpleadoID, RolID) VALUES (?, 1)").run(emp);
  token = signToken(emp, 1);
  id = Number(db.prepare("INSERT INTO Productos (ProductName, Precio, Stock, empresa_id, is_active) VALUES ('MOTIVO TEST', 1, 10, 1, 1)").run().lastInsertRowid);
});
after(() => {
  server?.close();
  try { db?.close(); } catch {}
  for (const e of ["", "-wal", "-shm"]) { try { fs.unlinkSync(tmp + e); } catch {} }
});

const pedir = (metodo, ruta, body) => fetch(base + ruta, { method: metodo, headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
const stock = () => db.prepare("SELECT Stock FROM Productos WHERE ProductID = ?").pluck().get(id);
const ultimo = () => db.prepare("SELECT tipo, valor_anterior a, valor_nuevo n, motivo, observacion FROM ProductoHistorial WHERE product_id = ? ORDER BY id DESC").get(String(id));

test("editar el stock sin motivo no se guarda; con motivo queda en el Historial", op, async () => {
  assert.equal((await pedir("PUT", `/products/${id}`, { stock: 7 })).status, 400);
  assert.equal(stock(), 10);
  assert.equal((await pedir("PUT", `/products/${id}`, { stock: 7, motivo: "Conteo de inventario", observacion: "conteo viernes" })).status, 200);
  assert.equal(stock(), 7);
  assert.deepEqual({ ...ultimo() }, { tipo: "stock_edit", a: 10, n: 7, motivo: "Conteo de inventario", observacion: "conteo viernes" });
});

test("guardar la ficha sin cambiar el stock no pide motivo", op, async () => {
  assert.equal((await pedir("PUT", `/products/${id}`, { name: "MOTIVO TEST", stock: 7 })).status, 200);
});

test("el ajuste (+/-) también exige motivo", op, async () => {
  assert.equal((await pedir("POST", `/products/${id}/adjust-stock`, { delta: -2, motivo: "libre" })).status, 400);
  assert.equal((await pedir("POST", `/products/${id}/adjust-stock`, { delta: -2, motivo: "Rotura o vencimiento" })).status, 200);
  assert.equal(stock(), 5);
  assert.deepEqual({ ...ultimo() }, { tipo: "ajuste", a: 7, n: 5, motivo: "Rotura o vencimiento", observacion: null });
  const r = await (await fetch(`${base}/products/history?motivo=${encodeURIComponent("Rotura o vencimiento")}&limit=2000`, { headers: { Authorization: `Bearer ${token}` } })).json();
  assert.ok(r.rows.every((x) => x.motivo === "Rotura o vencimiento") && r.rows.some((x) => Number(x.product_id) === id), "el filtro por motivo anda");
});

test("la ruta vieja sin rastro ya no existe", op, async () => {
  assert.equal((await pedir("PATCH", `/products/${id}/stock`, { delta: 100 })).status, 404);
  assert.equal(stock(), 5);
});
