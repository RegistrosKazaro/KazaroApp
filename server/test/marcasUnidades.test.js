// Marcas y unidades de medida (parte 6): catálogos por empresa y su asignación a insumos.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = path.join(os.tmpdir(), `kz-marcas-${process.pid}.db`);
const origen = path.resolve(import.meta.dirname, "../Kazaro.db");
const hayBase = fs.existsSync(origen);
if (hayBase) { fs.copyFileSync(origen, tmp); process.env.DB_PATH = tmp; }

const { db } = await import("../src/db.js");
const mu = await import("../src/marcasUnidades.js");

after(() => { for (const ext of ["", "-wal", "-shm"]) { try { fs.unlinkSync(tmp + ext); } catch {} } });

const sufijo = () => Math.random().toString(36).slice(2, 8).toUpperCase();
const error = (fn) => { try { fn(); } catch (e) { return e; } assert.fail("tenía que fallar"); };

test("cada empresa arranca con unidades base", (t) => {
  if (!hayBase) return t.skip("sin base local");
  const codigos = mu.listar(db, { empresaId: 1, tipo: "unidades" }).map((u) => u.codigo);
  assert.ok(codigos.includes("UN") && codigos.includes("LT"));
});

test("crear, no repetir y validar", (t) => {
  if (!hayBase) return t.skip("sin base local");
  const nombre = `Marca ${sufijo()}`;
  const m = mu.crear(db, { empresaId: 1, tipo: "marcas", body: { nombre: `  ${nombre} ` } });
  assert.equal(m.nombre, nombre);
  assert.equal(error(() => mu.crear(db, { empresaId: 1, tipo: "marcas", body: { nombre: nombre.toLowerCase() } })).status, 409);
  // La otra empresa puede tener una con el mismo nombre.
  assert.ok(mu.crear(db, { empresaId: 2, tipo: "marcas", body: { nombre } }).id);
  assert.match(error(() => mu.crear(db, { empresaId: 1, tipo: "unidades", body: { nombre: "Galón" } })).message, /código/);
  assert.match(error(() => mu.crear(db, { empresaId: 1, tipo: "unidades", body: { nombre: "Galón", codigo: "GA LON" } })).message, /sin espacios/);
  assert.equal(error(() => mu.listar(db, { empresaId: 1, tipo: "rubros" })).status, 404);
});

test("asignar a un insumo: misma empresa, activa, y la que ya tenía sigue valiendo", (t) => {
  if (!hayBase) return t.skip("sin base local");
  const marca = mu.crear(db, { empresaId: 1, tipo: "marcas", body: { nombre: `Asig ${sufijo()}` } });
  const ajena = mu.crear(db, { empresaId: 2, tipo: "marcas", body: { nombre: `Ajena ${sufijo()}` } });
  const lt = mu.listar(db, { empresaId: 1, tipo: "unidades" }).find((u) => u.codigo === "LT");

  assert.deepEqual(mu.asignacion(db, { empresaId: 1, body: { marcaId: marca.id, unidadId: String(lt.id) } }),
    { marca_id: marca.id, unidad_id: lt.id });
  assert.deepEqual(mu.asignacion(db, { empresaId: 1, body: { marcaId: "" } }), { marca_id: null });
  assert.deepEqual(mu.asignacion(db, { empresaId: 1, body: { name: "x" } }), {});
  assert.match(error(() => mu.asignacion(db, { empresaId: 1, body: { marcaId: ajena.id } })).message, /no existe/);

  const pid = Number(db.prepare(`INSERT INTO Productos (ProductName, Precio, Stock, empresa_id, is_active, marca_id) VALUES ('MU', 1, 0, 1, 1, ?)`)
    .run(marca.id).lastInsertRowid);
  assert.equal(mu.listar(db, { empresaId: 1, tipo: "marcas" }).find((m) => m.id === marca.id).insumos, 1);

  mu.editar(db, { empresaId: 1, tipo: "marcas", id: marca.id, body: { activo: false } });
  assert.match(error(() => mu.asignacion(db, { empresaId: 1, body: { marcaId: marca.id } })).message, /desactivada/);
  assert.deepEqual(mu.asignacion(db, { empresaId: 1, body: { marcaId: marca.id }, productoId: pid }), { marca_id: marca.id });
  assert.equal(error(() => mu.editar(db, { empresaId: 2, tipo: "marcas", id: marca.id, body: { nombre: "x" } })).status, 404);
});
