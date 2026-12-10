// Parte 3a de la réplica de Flexxus (10/12/2026): ficha de proveedores.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cuitValido } from "../src/proveedores.js";

test("CUIT: el dígito verificador detecta los errores de tipeo", () => {
  assert.equal(cuitValido("20-12345678-6"), true);
  assert.equal(cuitValido("30123456781"), true);
  assert.equal(cuitValido("20-12345678-5"), false);   // un número mal
  assert.equal(cuitValido("2012345678"), false);      // le falta uno
});

const tmp = path.join(os.tmpdir(), `kz_proveedores_${Date.now()}.db`);
const origen = path.resolve(import.meta.dirname, "../Kazaro.db");
const op = { skip: !fs.existsSync(origen) };
let db, server, base, tokenK, tokenP;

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
    const id = Number(db.prepare("INSERT INTO Empleados (Nombre, Apellido, Email, is_active, username, empresa_id) VALUES ('T','T','',1,?,?)").run(`prov_${e}_${Date.now()}`, e).lastInsertRowid);
    db.prepare("INSERT INTO Roles_Empleados (EmpleadoID, RolID) VALUES (?, 5)").run(id);
    return signToken(id, e);
  };
  tokenK = usuario(1);
  tokenP = usuario(2);
});
after(() => {
  server?.close();
  try { db?.close(); } catch {}
  for (const e of ["", "-wal", "-shm"]) { try { fs.unlinkSync(tmp + e); } catch {} }
});

const pedir = async (token, metodo, ruta, body) => {
  const r = await fetch(base + ruta, { method: metodo, body: body && JSON.stringify(body),
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" } });
  return { status: r.status, data: await r.json() };
};

test("alta, CUIT repetido, CUIT inválido, edición y separación por empresa", op, async () => {
  const ficha = { razonSocial: "  Distribuidora   Sur SA ", cuit: "20123456786", condicionIva: 1,
    iibbCondicion: "Convenio Multilateral", provincia: "Córdoba", plazoPagoDias: "30" };

  const alta = await pedir(tokenK, "POST", "/proveedores", ficha);
  assert.equal(alta.status, 200);

  const lista = (await pedir(tokenK, "GET", "/proveedores")).data;
  const p = lista.rows.find((x) => x.id === alta.data.id);
  assert.equal(p.razonSocial, "Distribuidora Sur SA");
  assert.equal(p.cuit, "20-12345678-6");
  assert.equal(p.plazoPagoDias, 30);
  assert.ok(lista.condicionesIva.length > 0);

  assert.equal((await pedir(tokenK, "POST", "/proveedores", ficha)).status, 409, "mismo CUIT en la misma empresa");
  assert.equal((await pedir(tokenK, "POST", "/proveedores", { ...ficha, cuit: "20123456785" })).status, 400);
  assert.equal((await pedir(tokenK, "POST", "/proveedores", { ...ficha, condicionIva: 99 })).status, 400);

  // Pazar no lo ve, y puede tener el mismo proveedor con su propia ficha.
  assert.ok(!(await pedir(tokenP, "GET", "/proveedores")).data.rows.some((x) => x.id === alta.data.id));
  assert.equal((await pedir(tokenP, "POST", "/proveedores", ficha)).status, 200);
  assert.equal((await pedir(tokenP, "PUT", `/proveedores/${alta.data.id}`, ficha)).status, 404);

  const baja = await pedir(tokenK, "PUT", `/proveedores/${alta.data.id}`, { ...ficha, activo: false });
  assert.equal(baja.status, 200);
  const despues = (await pedir(tokenK, "GET", "/proveedores")).data.rows.find((x) => x.id === alta.data.id);
  assert.equal(despues.activo, 0);
});
