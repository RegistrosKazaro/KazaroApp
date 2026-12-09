// Parte 2 de la réplica de Flexxus (09/12/2026): toma de inventario.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = path.join(os.tmpdir(), `kz_inventario_${Date.now()}.db`);
const origen = path.resolve(import.meta.dirname, "../Kazaro.db");
const op = { skip: !fs.existsSync(origen) };
let db, server, base, tokenK, tokenP, a, b, c;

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
  const usuario = (e) => {
    const id = Number(db.prepare("INSERT INTO Empleados (Nombre, Apellido, Email, is_active, username, empresa_id) VALUES ('T','T','',1,?,?)").run(`inv_${e}_${Date.now()}`, e).lastInsertRowid);
    db.prepare("INSERT INTO Roles_Empleados (EmpleadoID, RolID) VALUES (?, (SELECT RolID FROM Roles WHERE lower(Nombre) = 'deposito'))").run(id);
    return signToken(id, e);
  };
  tokenK = usuario(1);
  tokenP = usuario(2);
  // Ningún inventario abierto de la copia molesta a la prueba.
  db.prepare("UPDATE inventarios SET estado = 'cerrado' WHERE estado = 'abierto'").run();
  const prod = (stock) => Number(db.prepare("INSERT INTO Productos (ProductName, Precio, Stock, empresa_id, is_active) VALUES ('INV TEST', 1, ?, 1, 1)").run(stock).lastInsertRowid);
  a = prod(10); b = prod(20); c = prod(30);
});
after(() => {
  server?.close();
  try { db?.close(); } catch {}
  for (const e of ["", "-wal", "-shm"]) { try { fs.unlinkSync(tmp + e); } catch {} }
});

const pedir = (metodo, ruta, body, tk = tokenK) => fetch(base + ruta, { method: metodo, headers: { "Content-Type": "application/json", Authorization: `Bearer ${tk}` }, body: body ? JSON.stringify(body) : undefined });
const stock = (id) => db.prepare("SELECT Stock FROM Productos WHERE ProductID = ?").pluck().get(id);

test("abrir, contar, cerrar: ajusta sólo lo contado con diferencia y respeta lo que salió después", op, async () => {
  assert.equal((await pedir("POST", "/inventarios", { nombre: " " })).status, 400, "sin nombre no abre");
  const r = await pedir("POST", "/inventarios", { nombre: "Conteo prueba" });
  assert.equal(r.status, 200);
  const { id } = await r.json();
  assert.equal((await pedir("POST", "/inventarios", { nombre: "otro" })).status, 409, "uno abierto por vez");

  assert.equal((await pedir("PUT", `/inventarios/${id}/items/${a}`, { contado: -1 })).status, 400);
  const fila = await (await pedir("PUT", `/inventarios/${id}/items/${a}`, { contado: 7 })).json();
  assert.deepEqual({ sistema: fila.sistema, contado: fila.contado, diferencia: fila.diferencia }, { sistema: 10, contado: 7, diferencia: -3 });
  await pedir("PUT", `/inventarios/${id}/items/${b}`, { contado: 20 });   // sin diferencia
  // c no se cuenta.

  // Después de contar sale un pedido de 2 de "a": el ajuste tiene que respetarlo.
  db.prepare("UPDATE Productos SET Stock = Stock - 2 WHERE ProductID = ?").run(a);

  const det = await (await pedir("GET", `/inventarios/${id}`)).json();
  assert.ok(det.items.length > 3 && det.items.some((x) => x.productoId === c && x.contado === null));

  const cierre = await (await pedir("POST", `/inventarios/${id}/cerrar`)).json();
  assert.equal(cierre.ajustados, 1);
  assert.equal(stock(a), 5, "10 en sistema, 7 contados (−3), y después salieron 2: queda 5");
  assert.equal(stock(b), 20);
  assert.equal(stock(c), 30, "lo no contado no se toca");
  const h = db.prepare("SELECT tipo, valor_anterior x, valor_nuevo y, motivo, observacion FROM ProductoHistorial WHERE product_id = ? ORDER BY id DESC").get(String(a));
  assert.deepEqual({ ...h }, { tipo: "inventario", x: 8, y: 5, motivo: "Conteo de inventario", observacion: `Inventario #${id}: Conteo prueba` });

  assert.equal((await pedir("POST", `/inventarios/${id}/cerrar`)).status, 409, "no se cierra dos veces");
  assert.equal((await pedir("PUT", `/inventarios/${id}/items/${c}`, { contado: 1 })).status, 409, "cerrado no se cuenta");
  const lista = await (await pedir("GET", "/inventarios")).json();
  assert.equal(lista.rows.find((x) => x.id === id).estado, "cerrado");
});

test("cada empresa ve sólo sus inventarios", op, async () => {
  const { id } = await (await pedir("POST", "/inventarios", { nombre: "Kazaro sola" })).json();
  assert.equal((await pedir("GET", `/inventarios/${id}`, null, tokenP)).status, 404);
  assert.equal((await pedir("POST", `/inventarios/${id}/cerrar`, null, tokenP)).status, 404);
  assert.equal((await pedir("PUT", `/inventarios/${id}/items/${a}`, { contado: 1 })).status, 200);
});