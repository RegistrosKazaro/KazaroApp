// Marcas y unidades de medida (parte 6, como Flexxus): dos catálogos por
// empresa que se asignan a cada insumo. En Flexxus cada artículo lleva
// "codigomarca" y "codigounidadmedida"; el código de acá es el que va a viajar
// cuando haya acceso, así que se puede editar para que coincida con su ABM.
//
// Productos.Unit queda como está: sólo tiene "0" o "1" y no significa nada.

const falla = (mensaje, status = 400) => Object.assign(new Error(mensaje), { status });

export const CATALOGOS = {
  marcas: { tabla: "marcas", columna: "marca_id", nombre: "marca" },
  unidades: { tabla: "unidades_medida", columna: "unidad_id", nombre: "unidad" },
};

// Punto de partida para que la lista no arranque vacía. Se pueden editar o desactivar.
const UNIDADES_BASE = [
  ["UN", "Unidad"], ["LT", "Litro"], ["KG", "Kilo"], ["MT", "Metro"],
  ["PAR", "Par"], ["CJ", "Caja"], ["PQ", "Paquete"], ["RL", "Rollo"],
];

export function ensureMarcasUnidades(db) {
  for (const { tabla } of Object.values(CATALOGOS)) {
    db.exec(`CREATE TABLE IF NOT EXISTS ${tabla} (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      empresa_id INTEGER NOT NULL,
      codigo TEXT,
      nombre TEXT NOT NULL,
      activo INTEGER NOT NULL DEFAULT 1,
      created_at TEXT DEFAULT (datetime('now'))
    )`);
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS ux_${tabla}_nombre ON ${tabla}(empresa_id, nombre COLLATE NOCASE)`);
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS ux_${tabla}_codigo ON ${tabla}(empresa_id, codigo COLLATE NOCASE) WHERE codigo IS NOT NULL`);
  }
  const cols = db.prepare("PRAGMA table_info(Productos)").all().map((c) => c.name.toLowerCase());
  for (const { columna } of Object.values(CATALOGOS)) {
    if (cols.length && !cols.includes(columna)) db.exec(`ALTER TABLE Productos ADD COLUMN ${columna} INTEGER DEFAULT NULL`);
  }
  const empresas = db.prepare("SELECT DISTINCT empresa_id AS e FROM Productos WHERE empresa_id IS NOT NULL").all().map((r) => r.e);
  const ins = db.prepare("INSERT OR IGNORE INTO unidades_medida (empresa_id, codigo, nombre) VALUES (?, ?, ?)");
  for (const e of empresas) {
    if (db.prepare("SELECT 1 FROM unidades_medida WHERE empresa_id = ? LIMIT 1").get(e)) continue;
    for (const [codigo, nombre] of UNIDADES_BASE) ins.run(e, codigo, nombre);
  }
}

function catalogo(tipo) {
  const c = CATALOGOS[tipo];
  if (!c) throw falla("Catálogo inexistente", 404);
  return c;
}

/** El catálogo con cuántos insumos activos lo usan. */
export function listar(db, { empresaId, tipo }) {
  const { tabla, columna } = catalogo(tipo);
  return db.prepare(`
    SELECT c.id, c.codigo, c.nombre, c.activo,
           (SELECT COUNT(*) FROM Productos p WHERE p.${columna} = c.id AND p.empresa_id = c.empresa_id AND COALESCE(p.is_active,1) = 1) AS insumos
      FROM ${tabla} c WHERE c.empresa_id = ? ORDER BY c.activo DESC, c.nombre COLLATE NOCASE`).all(Number(empresaId));
}

function leer(body = {}, tipo) {
  const nombre = String(body.nombre ?? "").trim().replace(/\s+/g, " ");
  const codigo = String(body.codigo ?? "").trim().toUpperCase() || null;
  if (!nombre) throw falla(`Escribí el nombre de la ${CATALOGOS[tipo].nombre}.`);
  if (nombre.length > 60) throw falla("El nombre es muy largo (hasta 60 letras).");
  if (tipo === "unidades" && !codigo) throw falla("La unidad necesita un código corto (por ejemplo LT).");
  if (codigo && !/^[A-Z0-9.\-]{1,10}$/.test(codigo)) throw falla("El código: hasta 10 letras o números, sin espacios.");
  return { nombre, codigo };
}

function repetido(e, tipo) {
  if (/UNIQUE/i.test(String(e?.message))) {
    throw falla(`Ya hay una ${CATALOGOS[tipo].nombre} con ese ${/codigo/i.test(e.message) ? "código" : "nombre"}.`, 409);
  }
  throw e;
}

export function crear(db, { empresaId, tipo, body }) {
  const { tabla } = catalogo(tipo);
  const { nombre, codigo } = leer(body, tipo);
  try {
    const id = db.prepare(`INSERT INTO ${tabla} (empresa_id, codigo, nombre) VALUES (?, ?, ?)`).run(Number(empresaId), codigo, nombre).lastInsertRowid;
    return { id: Number(id), nombre, codigo };
  } catch (e) { return repetido(e, tipo); }
}

/** Cambia nombre/código, o activa/desactiva (desactivar no lo saca de los insumos que ya lo tienen). */
export function editar(db, { empresaId, tipo, id, body }) {
  const { tabla } = catalogo(tipo);
  const actual = db.prepare(`SELECT * FROM ${tabla} WHERE id = ? AND empresa_id = ?`).get(Number(id), Number(empresaId));
  if (!actual) throw falla("No existe", 404);
  const { nombre, codigo } = leer({ nombre: body?.nombre ?? actual.nombre, codigo: body?.codigo !== undefined ? body.codigo : actual.codigo }, tipo);
  const activo = body?.activo === undefined ? actual.activo : (body.activo ? 1 : 0);
  try {
    db.prepare(`UPDATE ${tabla} SET nombre = ?, codigo = ?, activo = ? WHERE id = ?`).run(nombre, codigo, activo, actual.id);
  } catch (e) { return repetido(e, tipo); }
  return { id: actual.id, nombre, codigo, activo };
}

/**
 * Para guardar un insumo: devuelve { marca_id, unidad_id } con lo que vino en el
 * body (marcaId / unidadId). "" o null lo quita. Sólo acepta valores de la
 * misma empresa y activos; un valor que ya tenía y se desactivó se deja pasar.
 */
export function asignacion(db, { empresaId, body = {}, productoId = null }) {
  const sets = {};
  for (const [tipo, campo] of [["marcas", "marcaId"], ["unidades", "unidadId"]]) {
    if (body[campo] === undefined) continue;
    const { tabla, columna, nombre } = CATALOGOS[tipo];
    const v = body[campo];
    if (v === "" || v === null) { sets[columna] = null; continue; }
    const fila = db.prepare(`SELECT id, activo FROM ${tabla} WHERE id = ? AND empresa_id = ?`).get(Number(v), Number(empresaId));
    if (!fila) throw falla(`La ${nombre} elegida no existe.`);
    const yaLaTenia = productoId != null
      && db.prepare(`SELECT 1 FROM Productos WHERE ProductID = ? AND ${columna} = ?`).get(Number(productoId), fila.id);
    if (!fila.activo && !yaLaTenia) throw falla(`La ${nombre} elegida está desactivada.`);
    sets[columna] = fila.id;
  }
  return sets;
}
