// Registro de actividad (02/12/2026): cada acción que modifica algo queda con
// quién la hizo, y también cada entrada al sistema, buena o mala.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";

const tmp = path.join(os.tmpdir(), `kz_actividad_${Date.now()}.db`);
const origen = path.resolve(import.meta.dirname, "../Kazaro.db");
const op = { skip: !fs.existsSync(origen) };
let db, server, base, token, tokenPazar, admin;

before(async () => {
  if (op.skip) return;
  fs.copyFileSync(origen, tmp);
  Object.assign(process.env, { DB_PATH: tmp, JWT_SECRET: "secreto-de-prueba-largo-123456", MAIL_DISABLE: "1" });
  ({ db } = await import("../src/db.js"));
  const express = (await import("express")).default;
  const { requireAuth, signToken } = await import("../src/middleware/auth.js");
  const { default: adminRoutes } = await import("../src/routes/admin.js");
  const app = express();
  app.use(express.json());
  // Una ruta cualquiera que modifica, con requireAuth dos veces como en las rutas reales.
  app.post("/deposito/orders/:id/confirm", requireAuth, requireAuth, (req, res) => res.json({ ok: true }));
  app.put("/deposito/orders/:id/items", requireAuth, (req, res) => res.status(400).json({ error: "no" }));
  app.get("/deposito/orders", requireAuth, (req, res) => res.json([]));
  app.put("/notifications/:id/read", requireAuth, (req, res) => res.json({ ok: true }));
  app.use("/admin", adminRoutes);
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
  const crear = (u, e, rol) => {
    const id = Number(db.prepare("INSERT INTO Empleados (Nombre, Apellido, Email, is_active, username, empresa_id) VALUES ('T','T','',1,?,?)").run(u, e).lastInsertRowid);
    db.prepare("INSERT INTO Roles_Empleados (EmpleadoID, RolID) VALUES (?, ?)").run(id, rol);
    return id;
  };
  admin = `admin_${Date.now()}`;
  token = signToken(crear(admin, 1, 1), 1);
  tokenPazar = signToken(crear(`pz_${Date.now()}`, 2, 1), 2);
});
after(() => {
  server?.close();
  try { db?.close(); } catch {}
  for (const e of ["", "-wal", "-shm"]) { try { fs.unlinkSync(tmp + e); } catch {} }
});

const pedir = (metodo, ruta, tk = token) => fetch(base + ruta, { method: metodo, headers: { Authorization: `Bearer ${tk}` } });
const espera = () => new Promise((r) => setTimeout(r, 30));

test("cada acción que modifica queda una vez, con la persona y el resultado", op, async () => {
  const antes = db.prepare("SELECT COUNT(*) FROM actividad").pluck().get();
  await pedir("POST", "/deposito/orders/2034/confirm");
  await pedir("PUT", "/deposito/orders/2034/items");
  await pedir("GET", "/deposito/orders");
  await pedir("PUT", "/notifications/5/read");
  await espera();
  const filas = db.prepare("SELECT usuario, metodo, ruta, estado, empresa_id FROM actividad WHERE id > ? ORDER BY id").all(
    db.prepare("SELECT COALESCE(MAX(id),0) FROM actividad").pluck().get() - (db.prepare("SELECT COUNT(*) FROM actividad").pluck().get() - antes));
  assert.deepEqual(filas, [
    { usuario: admin, metodo: "POST", ruta: "/deposito/orders/2034/confirm", estado: 200, empresa_id: 1 },
    { usuario: admin, metodo: "PUT", ruta: "/deposito/orders/2034/items", estado: 400, empresa_id: 1 },
  ], "una fila por acción, sin las consultas ni las notificaciones");
});

test("sin sesión no se registra nada a nombre de nadie", op, async () => {
  const antes = db.prepare("SELECT COUNT(*) FROM actividad").pluck().get();
  assert.equal((await pedir("POST", "/deposito/orders/1/confirm", "basura")).status, 401);
  await espera();
  assert.equal(db.prepare("SELECT COUNT(*) FROM actividad").pluck().get(), antes);
});

test("la pantalla filtra por persona y cada empresa ve sólo lo suyo", op, async () => {
  await pedir("POST", "/deposito/orders/9/confirm", tokenPazar);
  await espera();
  const hoy = new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 10);
  const r = await (await pedir("GET", `/admin/actividad?desde=${hoy}&hasta=${hoy}`)).json();
  assert.ok(r.filas.some((f) => f.ruta === "/deposito/orders/2034/confirm"));
  assert.ok(!r.filas.some((f) => f.ruta === "/deposito/orders/9/confirm"), "Kazaro no ve lo de Pazar");
  assert.ok(r.usuarios.includes(admin));
  const solo = await (await pedir("GET", `/admin/actividad?usuario=nadie&desde=${hoy}&hasta=${hoy}`)).json();
  assert.equal(solo.filas.length, 0);
});

test("las entradas al sistema, buenas y fallidas", op, async () => {
  const { default: authRoutes } = await import("../src/routes/auth.js");
  const express = (await import("express")).default;
  const app = express();
  app.use(express.json());
  app.use("/auth", authRoutes);
  const s = app.listen(0);
  const url = `http://127.0.0.1:${s.address().port}/auth/login`;
  const { default: argon2 } = await import("argon2");
  const u = `log_${Date.now()}`;
  db.prepare("INSERT INTO Empleados (Nombre, Apellido, Email, is_active, username, empresa_id, password_hash) VALUES ('L','L','',1,?,1,?)").run(u, await argon2.hash("clave-buena"));
  const entrar = (password) => fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: u, password, empresaSlug: "kazaro" }) });
  assert.equal((await entrar("mala")).status, 401);
  assert.equal((await entrar("clave-buena")).status, 200);
  await espera();
  s.close();
  const filas = db.prepare("SELECT estado, empleado_id IS NOT NULL AS conId FROM actividad WHERE usuario = ? AND ruta = '/auth/login' ORDER BY id").all(u);
  assert.deepEqual(filas, [{ estado: 401, conId: 0 }, { estado: 200, conId: 1 }]);
  const guardo = db.prepare("SELECT COUNT(*) FROM actividad WHERE ruta LIKE '%clave%' OR usuario LIKE '%clave%'").pluck().get();
  assert.equal(guardo, 0, "la contraseña no se guarda en ningún lado");
});

test("Historial carga, y cada empresa ve sólo sus insumos", op, async () => {
  const prod = (e) => Number(db.prepare("INSERT INTO Productos (ProductName, Precio, Stock, empresa_id, is_active) VALUES ('H', 1, 1, ?, 1)").run(e).lastInsertRowid);
  const k = prod(1), p = prod(2);
  const { registrarCambioProducto } = await import("../src/db.js");
  for (const id of [k, p]) registrarCambioProducto({ productId: id, nombre: "H", campo: "stock", anterior: 1, nuevo: 2, tipo: "manual_edit", usuario: "x" });
  const ids = async (tk, ruta) => (await (await pedir("GET", ruta, tk)).json()).rows.map((r) => Number(r.product_id));
  const r = await pedir("GET", "/admin/products/history?limit=2000");
  assert.equal(r.status, 200, "antes respondía 404: 'history' se tomaba como un id de insumo");
  const kaz = await ids(token, "/admin/products/history?limit=2000");
  assert.ok(kaz.includes(k) && !kaz.includes(p));
  const paz = await ids(tokenPazar, "/admin/products/history?limit=2000");
  assert.ok(paz.includes(p) && !paz.includes(k));
  const res = (await (await pedir("GET", "/admin/products/history/summary", tokenPazar)).json()).rows.map((r) => Number(r.product_id));
  assert.ok(!res.includes(k), "el resumen tampoco mezcla");
});
