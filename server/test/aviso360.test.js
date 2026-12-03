// Aviso por mail cuando 360 crea un servicio nuevo, en Kazaro o en Pazar (03/12/2026).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = path.join(os.tmpdir(), `kz_aviso360_${Date.now()}.db`);
const origen = path.resolve(import.meta.dirname, "../Kazaro.db");
const op = { skip: !fs.existsSync(origen) };
const TOKEN = "token-de-prueba-360-largo";
let db, server, base, avisar, legajo;

before(async () => {
  if (op.skip) return;
  fs.copyFileSync(origen, tmp);
  // El mail apagado: sendMail falla y deja la fila en email_log, que es lo que se mira.
  Object.assign(process.env, { DB_PATH: tmp, INTEGRACION_360_TOKEN: TOKEN, MAIL_DISABLE: "1", SMTP_HOST: "" });
  ({ db } = await import("../src/db.js"));
  for (const e of [1, 2]) db.prepare("INSERT OR REPLACE INTO EmpresaMailConfig (empresa_id, key, value) VALUES (?, 'MAIL_DISABLE', '1')").run(e);
  const express = (await import("express")).default;
  const r360 = await import("../src/routes/integracion360.js");
  avisar = r360.avisarServicioNuevo;
  const app = express();
  app.use(express.json());
  app.use("/v1/360", r360.default);
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}/v1/360`;
  legajo = `L${Date.now()}`.slice(-9);
  const sup = Number(db.prepare("INSERT INTO Empleados (Nombre, Apellido, Email, is_active, username, empresa_id, legajo) VALUES ('Ana','Sup','',1,?,1,?)").run(`sup_${legajo}`, legajo).lastInsertRowid);
  db.prepare("INSERT INTO Roles_Empleados (EmpleadoID, RolID) VALUES (?, 4)").run(sup);
});
after(() => { server?.close(); try { db?.close(); } catch {} for (const e of ["", "-wal", "-shm"]) { try { fs.unlinkSync(tmp + e); } catch {} } });

const alta = (body) => fetch(`${base}/servicios`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` }, body: JSON.stringify(body) });
const espera = () => new Promise((r) => setTimeout(r, 80));
const avisos = (id) => db.prepare("SELECT subject FROM email_log WHERE entity_type = 'Servicio' AND entity_id = ?").pluck().all(String(id));

test("servicio nuevo en Kazaro y en Pazar: un aviso cada uno; reintento y vínculo, ninguno", op, async () => {
  const sufijo = Date.now();
  const k = await (await alta({ externoId: `K${sufijo}`, empresa: "kazaro", nombre: `AVISO K ${sufijo}`, supervisor: { legajo } })).json();
  const p = await (await alta({ externoId: `P${sufijo}`, empresa: "pazar", nombre: `AVISO P ${sufijo}` })).json();
  await espera();
  assert.equal(k.resultado, "creado");
  assert.equal(p.resultado, "creado");
  assert.deepEqual(avisos(k.servicio.id), [`Servicio nuevo desde 360 — Kazaro: AVISO K ${sufijo}`]);
  assert.equal(avisos(p.servicio.id).length, 1, "Pazar también avisa");

  // El mismo aviso de 360 otra vez: no es un servicio nuevo.
  await alta({ externoId: `K${sufijo}`, empresa: "kazaro", nombre: `AVISO K ${sufijo}`, supervisor: { legajo } });
  // Otro código de 360 con un nombre que ya existe: se vincula, no se crea.
  const v = await (await alta({ externoId: `V${sufijo}`, empresa: "pazar", nombre: `AVISO P ${sufijo}` })).json();
  await espera();
  assert.equal(v.resultado, "vinculado");
  assert.equal(avisos(k.servicio.id).length, 1);
  assert.equal(avisos(p.servicio.id).length, 1);
});

test("el mail dice qué se creó, y no se puede meter HTML por el nombre", op, async () => {
  const enviados = [];
  await avisar({
    empresa: { EmpresaID: 1, nombre: "Kazaro" }, servicioId: 9999, nombre: "<b>X</b> & Cía", externoId: "E1",
    direccion: "Calle 1", ciudad: "Córdoba", supervisor: { legajo: "123", nombre: "Ana" },
    advertencias: ["Ya existe en Pazar."], enviar: async (m) => enviados.push(m),
  });
  const [m] = enviados;
  assert.equal(m.to, "nicolas.barcena@kazaro.com.ar");
  assert.equal(m.exclusive, true);
  for (const dato of ["Kazaro", "9999", "E1", "Calle 1, Córdoba", "Legajo 123 (Ana)", "Ya existe en Pazar.", "presupuesto"]) assert.ok(m.text.includes(dato), dato);
  assert.ok(m.html.includes("&lt;b&gt;X&lt;/b&gt; &amp; Cía") && !m.html.includes("<b>X</b>"));
});

test("si el mail falla, el alta no se cae", op, async () => {
  await avisar({ empresa: { EmpresaID: 2, nombre: "Pazar" }, servicioId: 1, nombre: "N", externoId: "E", enviar: async () => { throw new Error("SMTP caído"); } });
});
