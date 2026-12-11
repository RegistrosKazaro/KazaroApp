// server/src/db.js
import Database from "better-sqlite3";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { env } from "./utils/env.js";
import { sinAcentosSql, normalizarBusqueda } from "./utils/busqueda.js";
// Crea las tablas del mapeo servicio->depósito y de la cola de movimientos a
// Flexxus. Nada se envía todavía: por ahora sólo existen, vacías.
import { ensureTablas as ensureFlexxusOutbox } from "./integrations/flexxusOutbox.js";
import { ensureTablas as ensurePicking } from "./picking.js";
import { ensureMarcasUnidades } from "./marcasUnidades.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function uniq(list) {
  const seen = new Set();
  const out = [];
  for (const v of list) {
    const k = path.resolve(String(v));
    if (!seen.has(k)) { seen.add(k); out.push(k); }
  }
  return out;
}

function hasWalShm(basePath) {
  const dir = path.dirname(basePath);
  const base = path.basename(basePath, ".db");
  const wal = path.join(dir, `${base}.db-wal`);
  const shm = path.join(dir, `${base}.db-shm`);
  return fs.existsSync(wal) || fs.existsSync(shm);
}

function trySiblingDbFromWal(dir) {
  try {
    const entries = fs.readdirSync(dir).filter(f => /\.db-(wal|shm)$/i.test(f));
    for (const e of entries) {
      return path.join(dir, e.replace(/\.db-(wal|shm)$/i, ".db"));
    }
  } catch {}
  return null;
}

function resolveDbPath() {
  const inEnv = env.DB_PATH
    ? (path.isAbsolute(env.DB_PATH) ? env.DB_PATH : path.resolve(process.cwd(), env.DB_PATH))
    : null;

  // Si alguien dijo explícitamente qué base usar, se usa ESA y ninguna otra.
  // Antes, si el archivo no existía se seguía buscando Kazaro.db por todo el
  // proyecto y se abría la primera que apareciera: un error de tipeo en el
  // DB_PATH del .env levantaba el servidor contra una base equivocada, sin un
  // solo aviso. Ahora se devuelve la ruta pedida y el guardia de abajo corta.
  // Nada de buscar un "parecido": si el archivo pedido no está, se devuelve
  // igual y el guardia de abajo corta con un error claro.
  //
  // Acá hubo una excepción para el caso "falta el .db pero están sus WAL/SHM",
  // y estaba mal: buscaba CUALQUIER .db-wal de la carpeta, así que un DB_PATH
  // mal escrito terminaba abriendo otra base que estuviera al lado. Lo
  // encontró un test: alcanzó con que otro test dejara una base en la carpeta
  // temporal. En /home/ec2-user/data/kazaro/ habría abierto la base de verdad.
  if (inEnv) return inEnv;

  const candidates = uniq([
    inEnv,
    path.resolve(process.cwd(), "Kazaro.db"),
    path.resolve(process.cwd(), "data", "Kazaro.db"),
    path.resolve(__dirname, "Kazaro.db"),
    path.resolve(__dirname, "..", "Kazaro.db"),
    path.resolve(__dirname, "..", "data", "Kazaro.db"),
    path.resolve(process.cwd(), "..", "Kazaro.db"),
    path.resolve(process.cwd(), "..", "data", "Kazaro.db"),
    path.resolve(process.cwd(), "..", "..", "Kazaro.db"),
    path.resolve(process.cwd(), "..", "..", "data", "Kazaro.db"),
  ].filter(Boolean));

  for (const p of candidates) {
    try { if (fs.existsSync(p)) return p; } catch {}
  }

  const serverDir = path.resolve(__dirname, "..");
  const sib = trySiblingDbFromWal(serverDir);
  if (sib) return sib;

  return inEnv || path.resolve(process.cwd(), "Kazaro.db");
}

const dbPath = resolveDbPath();
export const DB_RESOLVED_PATH = dbPath;

const mustExistBecauseEnv = !!env.DB_PATH;
const mustExistBecauseWal = hasWalShm(dbPath);
const fileMustExist = mustExistBecauseEnv || mustExistBecauseWal;

if (fileMustExist && !fs.existsSync(dbPath)) {
  console.error(`[db] No se encontró la base en: ${dbPath}`);
  if (mustExistBecauseEnv) {
    console.error(`[db] DB_PATH está puesto en "${env.DB_PATH}" y ese archivo no existe.`);
    console.error("[db] NO se va a usar otra base en su lugar: corregí la ruta o copiá la base ahí.");
  }
  if (mustExistBecauseWal) {
    console.error("[db] Detecté WAL/SHM, pero falta el archivo .db principal. Copiá tu Kazaro.db junto a esos .db-wal/.db-shm");
  }
  throw new Error("Base de datos ausente. Ajustá DB_PATH o copiá Kazaro.db al directorio correcto.");
}

export const db = new Database(dbPath, { fileMustExist });
try { db.pragma("foreign_keys = ON"); } catch {}
try { db.pragma("journal_mode = WAL"); } catch {}
try { db.pragma("busy_timeout = 5000"); } catch {}

function norm(s) {
  return String(s ?? "")
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .trim();
}
export function tinfo(table) {
  try { return db.prepare(`PRAGMA table_info(${table})`).all(); }
  catch { return []; }
}
function allTables() {
  try {
    return db.prepare(`
      SELECT name FROM sqlite_master
      WHERE type='table' AND name NOT LIKE 'sqlite_%'
      ORDER BY name
    `).all().map(r => r.name);
  } catch { return []; }
}
function tableExists(name) {
  const lower = String(name).toLowerCase();
  return allTables().some(t => t.toLowerCase() === lower);
}
function hasRows(table) {
  try { return !!db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get(); }
  catch { return false; }
}
function fkList(table) {
  try { return db.prepare(`PRAGMA foreign_key_list(${table})`).all(); }
  catch { return []; }
}
function pickCol(info, candidates) {
  const names = info.map(c => c.name);
  for (const candRaw of candidates) {
    const cand = norm(candRaw);
    const hit = names.find(n => norm(n) === cand);
    if (hit) return hit;
  }
  return null;
}
export function pick(info, regex, fallback = null) {
  const hit = info.find(c => regex.test(String(c.name)));
  return hit ? hit.name : fallback;
}

const empInfo = tinfo("Empleados");
const empleadoIdCol =
  (empInfo.find(c => c.pk === 1)?.name) ||
  pickCol(empInfo, ["EmpleadosID","EmpleadoID","EmpleadoId","IdEmpleado","empleado_id","user_id","id","ID"]) ||
  "EmpleadosID";

const empRolInlineCol = pickCol(empInfo, ["rol","Rol","role","Role"]);

const reInfo = tinfo("Roles_Empleados");
const reEmpleadoIdCol =
  pickCol(reInfo, ["EmpleadoID","EmpleadoId","IdEmpleado","empleado_id","user_id","id_empleado"]) || "EmpleadoID";
const reRolIdCol =
  pickCol(reInfo, ["RolID","IdRol","rol_id","id_rol","id"]) || "RolID";

const rolesInfo = tinfo("Roles");
const rolesIdCol   = pickCol(rolesInfo, ["RolID","IdRol","rol_id","id_rol","id"]) || "RolID";
const rolesNameCol = pickCol(rolesInfo, ["Rol","Nombre","name","Descripcion","descripcion"]) || "Nombre";

export function getUserForLogin(userOrEmailInput) {
  try {
    if (!tableExists("Empleados")) return null;
    const eInfo = tinfo("Empleados");

    const idCol =
      (eInfo.find(c => c.pk === 1)?.name) ||
      pickCol(eInfo, ["EmpleadosID","EmpleadoID","IdEmpleado","empleado_id","user_id","id","ID"]) ||
      "EmpleadosID";

    const userCol  = pickCol(eInfo, ["username","user","usuario","Usuario"]);
    const emailCol = pickCol(eInfo, ["email","Email","correo","Correo"]);

    const hashCol   = pickCol(eInfo, ["password_hash","hash","pass_hash","PasswordHash"]);
    const plainCol  = pickCol(eInfo, ["password_plain","password","contrasena","contraseña","clave","pass","Password"]);
    const activeCol = pickCol(eInfo, ["is_active","activo","Activo","enabled","estado"]);

    if (!userCol && !emailCol) return null;

    const whereParts = [];
    const params = [];
    if (userCol)  { whereParts.push(`LOWER(TRIM(${userCol})) = LOWER(TRIM(?))`);  params.push(userOrEmailInput); }
    if (emailCol) { whereParts.push(`LOWER(TRIM(${emailCol})) = LOWER(TRIM(?))`); params.push(userOrEmailInput); }

    const sql = `
      SELECT
        ${idCol} AS id,
        TRIM(COALESCE(${userCol || "NULL"}, ${emailCol || "NULL"})) AS username,
        TRIM(${emailCol || "''"}) AS email,
        ${hashCol   ? `TRIM(${hashCol})`   : "NULL"} AS password_hash,
        ${plainCol  ? `TRIM(${plainCol})`  : "NULL"} AS password_plain,
        ${activeCol ? activeCol : "1"}     AS is_active
      FROM Empleados
      WHERE ${whereParts.join(" OR ")}
      LIMIT 1
    `;
    return db.prepare(sql).get(...params);
  } catch {
    return null;
  }
}

export function updateUserPasswordHash(userId, newHas){
  try {
    const cols = tinfo("Empleados");
    if(!cols.length) return false;

    const idCol=
    (cols.find(c=> c.pk === 1)?.name) || 
    pickCol(cols, ["EmpleadosID", "EmpleadoID","IdEmpleado","empleado_id","user_id", "id","ID"]) ||
    "EmpleadosID";

    const hasCol = pickCol(cols, ["password_hash","hash","pass_hash","PasswordHash"]) || "password_hash";
    const plainCol = pickCol(cols, ["password_plain","password","contrasena","contraseña","clave","pass","Password"]);

    const sql = `
    UPDATE Empleados
    SET ${hasCol} = ? ${plainCol ? `, ${plainCol} = NULL `: ""}
    WHERE ${idCol} = ?
    `;
    
    const res = db.prepare(sql).run(newHas, userId);
    return res?.changes > 0;
  } catch(e){
    console.error("[db] No se pudo actualizar el hash de contraseña:", e?.message || e);
    return false;
  }
}

export function getUserByUsername(username) {
  const u = getUserForLogin(username);
  if (!u) return null;
  return { id: u.id, username: u.username, email: u.email, password_hash: u.password_hash, is_active: u.is_active };
}
export function getUserById(id) {
  try {
    const eInfo = tinfo("Empleados");
    const idCol =
      (eInfo.find(c => c.pk === 1)?.name) ||
      pickCol(eInfo, ["EmpleadosID","EmpleadoID","IdEmpleado","empleado_id","user_id","id","ID"]) ||
      "EmpleadosID";

    const userCol  = pickCol(eInfo, ["username","user","usuario","Usuario"]);
    const emailCol = pickCol(eInfo, ["email","Email","correo","Correo"]);
    const nombre   = pickCol(eInfo, ["Nombre","nombre"]);
    const apellido = pickCol(eInfo, ["Apellido","apellido"]);


    const sql = `
      SELECT
        ${idCol} AS id,
        ${userCol  ? `TRIM(${userCol})` : "NULL"} AS username,
        ${emailCol ? `TRIM(${emailCol})` : "NULL"} AS email,
        ${nombre   ? `TRIM(${nombre})`   : "NULL"} AS Nombre,
        ${apellido ? `TRIM(${apellido})` : "NULL"} AS Apellido,
        ${eInfo.some((c) => c.name.toLowerCase() === "recibe_mail") ? "recibe_mail" : "NULL"} AS recibe_mail,
        1 AS is_active
      FROM Empleados
      WHERE ${idCol} = ?
      LIMIT 1
    `;
    return db.prepare(sql).get(id) || null;
  } catch {
    return null;
  }
}
export function getUserRoles(userId) {
  try {
    if (tableExists("Roles_Empleados") && tableExists("Roles")) {
      const rows = db.prepare(`
        SELECT r.${rolesNameCol} AS role
        FROM Roles_Empleados re
        JOIN Roles r ON r.${rolesIdCol} = re.${reRolIdCol}
        WHERE re.${reEmpleadoIdCol} = ?
      `).all(userId);
      const roles = rows.map(r => r.role).filter(Boolean);
      if (roles.length) return roles;
    }
    if (empRolInlineCol) {
      const row = db.prepare(`SELECT ${empRolInlineCol} AS role FROM Empleados WHERE ${empleadoIdCol} = ?`).get(userId);
      if (row?.role) return [String(row.role)];
    }
  } catch {}
  return [];
}
export function getRoleNameForEmployee(userId) {
  const roles = getUserRoles(userId);
  const pref = ["supervisor","Supervisor","administrativo","Administrativo","admin","Admin","administrador","Administrador"];
  const hit = roles.find(r => pref.includes(String(r)));
  return hit || roles[0] || null;
}
export function normalizeRoleName(role) {
  if (!role) return null;
  const r = String(role).trim().toLowerCase();
  if (["administrativo", "administrador", "admin"].includes(r)) return "administrativo";
  if (["supervisor"].includes(r)) return "supervisor";
  return null;
}

export function userHasRole(userId, role) {
  const target = normalizeRoleName(role);
  if (!target) return false;
  const roles = getUserRoles(userId).map(normalizeRoleName).filter(Boolean);
  return roles.includes(target);
}

const NAME_CANDIDATES  = ["Nombre","NombreProducto","Nombre_Producto","Descripcion","Detalle","Producto","Titulo","title","name","descripcion"];
const CODE_CANDIDATES  = ["Codigo","CodigoProducto","Codigo_Producto","SKU","sku","codigo","code","Code"];
const PRICE_CANDIDATES = ["Precio","precio","Price","Costo","costo","importe","Valor","valor"];
const STOCK_CANDIDATES = ["Stock","Existencia","Cantidad","Disponibilidad","stock","existencia","cantidad"];
const CAT_CANDIDATES   = [
  "CategoriaID","IdCategoria","categoria_id","RubroID","FamiliaID",
  "CategoriaProductoID","IdCategoriaProducto","categoria_producto_id",
  "ServicioID","IdServicio","servicio_id",
  "SeccionID","IdSeccion","seccion_id",
  "GrupoID","IdGrupo","grupo_id",
  "TipoID","IdTipo","tipo_id",
  "ClasificacionID","IdClasificacion","clasificacion_id",
  "CategoryID"
];
const CATNAME_CANDIDATES = [
  "Categoria","CategoriaNombre","NombreCategoria","Rubro","Familia","Servicio","Seccion",
  "Grupo","Tipo","Clasificacion","categoria_nombre","nombre_categoria","Nombre"
];
const CATTABLE_HINTS = ["categor","rubro","famil","servi","secci","grup","tipo","clasif"];

function scoreProductTable(tbl) {
  const info = tinfo(tbl);
  if (!info.length || !hasRows(tbl)) return { score: 0 };
  const hasName  = !!pickCol(info, NAME_CANDIDATES) || info.some(c => /TEXT/i.test(String(c.type)));
  const hasPrice = !!pickCol(info, PRICE_CANDIDATES);
  const hasCode  = !!pickCol(info, CODE_CANDIDATES);
  const maybeCat = !!pickCol(info, CAT_CANDIDATES) || !!pickCol(info, CATNAME_CANDIDATES);
  const blacklist = [
    "Empleados","Roles","Roles_Empleados","Pedidos","PedidoItems","Usuarios","Logs",
    "supervisor_services","service_products","Ordenes","OrdenesDetalles",
    "remitos","remito_items","email_log","Stock","sequences",
    "service_emails","service_budget","IncomingStock"
  ];
  if (blacklist.includes(tbl)) return { score: 0 };
  let score = 0;
  if (hasName)  score += 4;
  if (hasPrice) score += 2;
  if (hasCode)  score += 1;
  if (maybeCat) score += 2;
  return { score, info };
}
function chooseProductTable() {
  const candidates = allTables();
  let best = null, bestName = null;
  for (const t of candidates) {
    const s = scoreProductTable(t);
    if (s.score > 0 && (!best || s.score > best.score)) { best = s; bestName = t; }
  }
  if (!best) return null;
  return { table: bestName, info: best.info };
}
function findCategoryTableFor(productsTable, prodCatCol) {
  const fks = fkList(productsTable);
  const fk = fks.find(f => String(f.from).toLowerCase() === String(prodCatCol).toLowerCase());
  if (fk) {
    const info = tinfo(fk.table);
    const catId   = fk.to || (info.find(c => c.pk === 1)?.name) || pickCol(info, ["CategoriaID","IdCategoria","id","ID"]);
    const catName = pickCol(info, CATNAME_CANDIDATES);
    if (catId && catName) return { table: fk.table, catId, catName, info };
  }
  return null;
}
function chooseCategoryTable(products, prodCatCol) {
  if (!prodCatCol) return null;
  const tables = allTables();
  let best = null;
  for (const t of tables) {
    if (t === products) continue;
    const info = tinfo(t);
    if (!info.length || !hasRows(t)) continue;
    const black = [
      "Empleados","Roles","Roles_Empleados","Pedidos","PedidoItems","Usuarios","Logs",
      "supervisor_services","service_products","Ordenes","OrdenesDetalles",
      "remitos","remito_items","email_log","Stock","sequences",
      "service_emails","service_budget","IncomingStock"
    ];
    if (black.includes(t)) continue;

    const catId   = pickCol(info, ["CategoriaID","IdCategoria","categoria_id","RubroID","FamiliaID","ServicioID","SeccionID","GrupoID","TipoID","ClasificacionID","id","ID"]);
    const catName = pickCol(info, CATNAME_CANDIDATES);
    if (!catId || !catName) continue;

    let joinOK = false;
    try { joinOK = !!db.prepare(`SELECT 1 FROM ${products} p JOIN ${t} c ON p.${prodCatCol} = c.${catId} LIMIT 1`).get(); } catch {}
    let score = CATTABLE_HINTS.some(h => t.toLowerCase().includes(h)) ? 3 : 0;
    if (joinOK) score += 10;
    if (!best || score > best.score) best = { score, table: t, catId, catName };
  }
  return (best && best.score >= 10) ? best : null;
}

export function discoverCatalogSchema() {
  const chosen = chooseProductTable();
  if (!chosen) return { ok: false, reason: "No se encontró ninguna tabla que parezca catálogo de productos." };

  const products = chosen.table;
  const pinfo = chosen.info;

  let prodId = (pinfo.find(c => c.pk === 1)?.name)
            || pickCol(pinfo, ["ProductoID","IdProducto","producto_id","ArticuloID","ItemID","id","ID"])
            || "rowid";

  let prodName = pickCol(pinfo, NAME_CANDIDATES);
  if (!prodName) {
    const anyText = pinfo.find(c => /TEXT/i.test(String(c.type)));
    prodName = anyText ? anyText.name : pinfo[0].name;
  }
  const prodCat     = pickCol(pinfo, CAT_CANDIDATES);
  const prodCatName = pickCol(pinfo, CATNAME_CANDIDATES);
  const prodCode    = pickCol(pinfo, CODE_CANDIDATES);
  const prodPrice   = pickCol(pinfo, PRICE_CANDIDATES);
  const prodStock   = pickCol(pinfo, STOCK_CANDIDATES);

  let cat = null;
  if (prodCat) cat = findCategoryTableFor(products, prodCat) || chooseCategoryTable(products, prodCat);

  return {
    ok: true,
    tables: { categories: cat ? cat.table : null, products },
    cols: {
      prodId, prodName, prodCat, prodCatName, prodCode, prodPrice, prodStock,
      catId: cat?.catId || null,
      catName: cat?.catName || null
    }
  };
}

export function ensureVisibilitySchema() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ProductRoleVisibility (
      product_id INTEGER NOT NULL,
      role       TEXT    NOT NULL CHECK (LOWER(role) IN ('administrativo','supervisor','admin')),
      PRIMARY KEY (product_id, role)
    );
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_prv_role ON ProductRoleVisibility(role);`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_prv_product ON ProductRoleVisibility(product_id);`);
}
export function assignVisibility(productId, roleName) {
  const role = String(roleName || "").toLowerCase();
  if (!["administrativo","supervisor","admin"].includes(role)) {
    throw new Error(`Rol inválido: ${roleName}`);
  }
  return db.prepare(`
    INSERT OR IGNORE INTO ProductRoleVisibility (product_id, role)
    VALUES (?, ?)
  `).run(productId, role);
}
export function revokeVisibility(productId, roleName) {
  const role = String(roleName || "").toLowerCase();
  return db.prepare(`
    DELETE FROM ProductRoleVisibility
    WHERE product_id = ? AND LOWER(role) = ?
  `).run(productId, role);
}

/* Insumos que van y vuelven enteros: tachos, contenedores, carros. Cuando el
   depósito los recibe de vuelta suman stock otra vez, pero el servicio los usó
   igual, así que no se le descuentan del consumo. Ver ensureDevolucionesViews. */
export function ensureProductoRetornable() {
  try {
    const cols = tinfo("Productos").map((c) => c.name.toLowerCase());
    if (!cols.includes("retornable")) {
      db.exec(`ALTER TABLE Productos ADD COLUMN retornable INTEGER NOT NULL DEFAULT 0`);
    }
    // A qué insumos el depósito tiene que preguntarles cómo volvieron, y qué
    // pregunta se le hace:
    //   0  nada, vuelve al stock y se descuenta (el caso normal)
    //   1  líquidos y textiles → "¿cuánto queda?"  (sin abrir / más de ¾ / usado)
    //   2  herramientas        → "¿en qué estado?" (buen estado / roto)
    // Arranca en 0 para todos: hasta que se marquen, nada cambia.
    if (!cols.includes("pregunta_estado")) {
      db.exec(`ALTER TABLE Productos ADD COLUMN pregunta_estado INTEGER NOT NULL DEFAULT 0`);
    }
    // Lo que volvió abierto, usado o roto no entra al stock general: queda
    // aparte hasta que alguien lo revise y lo pase al stock o lo descarte. Si
    // entrara al stock general, medio bidón figuraría como un bidón lleno.
    if (!cols.includes("stock_remanente")) {
      db.exec(`ALTER TABLE Productos ADD COLUMN stock_remanente INTEGER NOT NULL DEFAULT 0`);
    }
    if (!cols.includes("codigo_barra")){
      db.exec(`ALTER TABLE Productos ADD COLUMN codigo_barra TEXT`);
    }
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_prod_codbarra
      ON Productos(empresa_id, codigo_barra)
      WHERE codigo_barra IS NOT NULL AND codigo_barra <> ''`);
  } catch (e) {
    console.error("[db] ensureProductoRetornable error:", e?.message || e);
  }
}
ensureProductoRetornable();

export function ensureProductHistorialTable() {
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS ProductoHistorial (
        id             INTEGER PRIMARY KEY AUTOINCREMENT,
        product_id     TEXT    NOT NULL,
        product_name   TEXT,
        product_code   TEXT,
        fecha          TEXT    NOT NULL,
        tipo           TEXT    NOT NULL,
        campo          TEXT    NOT NULL,
        valor_anterior REAL,
        valor_nuevo    REAL,
        diferencia     REAL,
        usuario        TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_ph_product ON ProductoHistorial(product_id);
      CREATE INDEX IF NOT EXISTS idx_ph_fecha   ON ProductoHistorial(fecha);
      CREATE INDEX IF NOT EXISTS idx_ph_campo   ON ProductoHistorial(campo);
      CREATE INDEX IF NOT EXISTS idx_ph_tipo    ON ProductoHistorial(tipo);
    `);
    const cols = db.prepare("PRAGMA table_info(ProductoHistorial)").all().map((c) => c.name);
    if (!cols.includes("motivo")) db.exec("ALTER TABLE ProductoHistorial ADD COLUMN motivo TEXT");
    if (!cols.includes("observacion")) db.exec("ALTER TABLE ProductoHistorial ADD COLUMN observacion TEXT");
  } catch (e) {
    console.error("[db] ensureProductHistorialTable error:", e?.message || e);
  }
}

export function registrarCambioProducto({ productId, nombre, codigo, campo, anterior, nuevo, tipo, usuario,motivo = null, observacion = null }) {
  try {
    ensureProductHistorialTable();

    const antNum = anterior == null ? null : Number(anterior);
    const newNum = nuevo    == null ? null : Number(nuevo);

    if (campo === "stock" || campo === "precio") {
      if (antNum === newNum) return;
      if (nuevo == null) return;
    }

    if (campo === "nombre" || campo === "codigo") {
      const antStr = anterior == null ? "" : String(anterior).trim();
      const newStr = nuevo    == null ? "" : String(nuevo).trim();
      if (antStr === newStr) return;
    }

    const diferencia = (campo === "stock" || campo === "precio")
      ? (newNum ?? 0) - (antNum ?? 0)
      : null;

    const nowArgentina = () => {
      const ar = new Date(Date.now() - 3 * 60 * 60 * 1000);
      return ar.toISOString().replace("T", " ").slice(0, 19);
    };

    db.prepare(`
      INSERT INTO ProductoHistorial
        (product_id, product_name, product_code, fecha, tipo, campo, valor_anterior, valor_nuevo, diferencia, usuario, motivo, observacion)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      String(productId),
      nombre  ?? null,
      codigo  ?? null,
      nowArgentina(),
      tipo,
      campo,
      (campo === "stock" || campo === "precio") ? antNum : (anterior ?? null),
      (campo === "stock" || campo === "precio") ? newNum : (nuevo    ?? null),
      diferencia,
      usuario ?? null,
      motivo ?? null,
      observacion ?? null
    );
  } catch (e) {
    console.error("[db] registrarCambioProducto error:", e?.message || e);
  }
}

export function leerEstadoActualProducto(id) {
  try {
    const sch = discoverCatalogSchema();
    if (!sch?.ok) return null;

    const { products } = sch.tables;
    const { prodId, prodName, prodPrice, prodStock, prodCode } = sch.cols;

    const row = db.prepare(`
      SELECT
        ${prodName}  AS nombre,
        ${prodCode  ? prodCode  : "NULL"} AS codigo,
        ${prodPrice ? prodPrice : "NULL"} AS precio,
        ${prodStock ? prodStock : "NULL"} AS stock
      FROM ${products}
      WHERE CAST(${prodId} AS TEXT) = CAST(? AS TEXT)
      LIMIT 1
    `).get(id);

    if (!row) return null;
    return {
      nombre: row.nombre ?? null,
      codigo: row.codigo ?? null,
      precio: row.precio != null ? Number(row.precio) : null,
      stock:  row.stock  != null ? Number(row.stock)  : null,
    };
  } catch {
    return null;
  }
}

export function ensureFlexxusMatchTable() {
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS FlexxusProductMatch (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        empresa_id    INTEGER NOT NULL DEFAULT 1,
        code          TEXT NOT NULL,
        product_id    TEXT,
        product_name  TEXT,
        app_stock     REAL,
        estado        TEXT NOT NULL,
        flexxus_sku   TEXT,
        flexxus_name  TEXT,
        flexxus_stock REAL,
        ultima_sync   TEXT,
        updated_at    TEXT NOT NULL,
        UNIQUE(empresa_id, code)
      );
      CREATE INDEX IF NOT EXISTS idx_fpm_estado ON FlexxusProductMatch(estado);
    `);
  } catch (e) {
    console.error("[db] ensureFlexxusMatchTable error:", e?.message || e);
  }
}

// Recalcula el matcheo de códigos de producto de Kazaro (empresa_id=1) contra
// Flexxus. Las columnas flexxus_* se completan a mano (o por API cuando exista
// la integración real) y esta función nunca las toca — solo refresca el lado
// de la app (código/nombre/stock) y recalcula el estado en base a esos datos.
// Pazar va a necesitar su propia pasada más adelante (su origen de datos
// externo puede no ser Flexxus), no se mezcla acá.
export function recomputeFlexxusMatch(usuario) {
  ensureFlexxusMatchTable();

  const sch = discoverCatalogSchema();
  if (!sch?.ok) throw new Error(sch?.reason || "No hay esquema de productos");

  const { products } = sch.tables;
  const { prodId, prodName, prodStock, prodCode } = sch.cols;
  if (!prodCode) throw new Error("La tabla de productos no tiene columna de código");

  const rows = db.prepare(`
    SELECT ${prodId} AS id, ${prodName} AS nombre, ${prodCode} AS codigo,
           ${prodStock ? prodStock : "NULL"} AS stock
    FROM ${products}
    WHERE ${prodCode} IS NOT NULL AND TRIM(${prodCode}) != ''
      AND empresa_id = 1
  `).all();

  const byCode = new Map();
  for (const r of rows) {
    const code = String(r.codigo).trim();
    if (!code) continue;
    byCode.set(code, {
      id: r.id,
      nombre: r.nombre,
      stock: r.stock != null ? Number(r.stock) : null,
    });
  }

  const now = new Date().toISOString();

  const estadoDeFila = (app, flexxus) => {
    if (flexxus.flexxus_stock == null && !flexxus.flexxus_name) return "pendiente_flexxus";
    if (flexxus.flexxus_name && String(flexxus.flexxus_name).trim().toLowerCase() !== String(app.nombre || "").trim().toLowerCase()) return "nombre_no_coincide";
    if (flexxus.flexxus_stock != null && Number(flexxus.flexxus_stock) !== app.stock) return "stock_no_coincide";
    return "ok";
  };

  const upsert = db.prepare(`
    INSERT INTO FlexxusProductMatch
      (empresa_id, code, product_id, product_name, app_stock, estado, updated_at)
    VALUES (1, @code, @productId, @productName, @appStock, @estado, @updatedAt)
    ON CONFLICT(empresa_id, code) DO UPDATE SET
      product_id   = excluded.product_id,
      product_name = excluded.product_name,
      app_stock    = excluded.app_stock,
      estado       = excluded.estado,
      updated_at   = excluded.updated_at
  `);

  const markMissing = db.prepare(`
    UPDATE FlexxusProductMatch
    SET estado = 'no_encontrado', product_id = NULL, product_name = NULL, app_stock = NULL, updated_at = ?
    WHERE empresa_id = 1 AND code = ?
  `);

  const tx = db.transaction(() => {
    for (const [code, app] of byCode.entries()) {
      const existing = db.prepare(
        `SELECT flexxus_sku, flexxus_name, flexxus_stock FROM FlexxusProductMatch WHERE empresa_id = 1 AND code = ?`
      ).get(code) || { flexxus_sku: null, flexxus_name: null, flexxus_stock: null };

      upsert.run({
        code,
        productId: app.id != null ? String(app.id) : null,
        productName: app.nombre ?? null,
        appStock: app.stock,
        estado: estadoDeFila(app, existing),
        updatedAt: now,
      });
    }

    const existingCodes = db.prepare(`SELECT code FROM FlexxusProductMatch WHERE empresa_id = 1`).all().map((r) => r.code);
    for (const code of existingCodes) {
      if (!byCode.has(code)) markMissing.run(now, code);
    }
  });
  tx();

  const summary = db.prepare(`SELECT estado, COUNT(*) AS total FROM FlexxusProductMatch WHERE empresa_id = 1 GROUP BY estado`).all();

  try {
    audit({ empresaId: 1, usuario: usuario || "admin", accion: "flexxus_match_refresh", entidad: "FlexxusProductMatch", entidadId: null, detalle: `${byCode.size} códigos procesados` });
  } catch {}

  return { total: byCode.size, summary, updatedAt: now };
}

export function listFlexxusMatch({ q = "", estado = "" } = {}) {
  ensureFlexxusMatchTable();
  const where = ["empresa_id = 1"];
  const params = [];
  if (q && q.trim()) {
    const like = `%${q.trim()}%`;
    where.push(`(code LIKE ? OR product_name LIKE ? OR flexxus_name LIKE ?)`);
    params.push(like, like, like);
  }
  if (estado && estado !== "todos") {
    where.push(`estado = ?`);
    params.push(estado);
  }
  return db.prepare(`
    SELECT * FROM FlexxusProductMatch
    WHERE ${where.join(" AND ")}
    ORDER BY
      CASE estado WHEN 'ok' THEN 1 ELSE 0 END,
      code ASC
    LIMIT 1000
  `).all(...params);
}

export function ensureIncomingStockTable() {
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS IncomingStock (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        product_id TEXT    NOT NULL,
        qty        INTEGER NOT NULL,
        eta        TEXT    NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_incoming_product ON IncomingStock(product_id);
      CREATE INDEX IF NOT EXISTS idx_incoming_eta     ON IncomingStock(eta);
    `);
  } catch (e) {
    console.error("[db] ensureIncomingStockTable error:", e?.message || e);
  }
}

export function getFutureIncomingForProduct(productId) {
  ensureIncomingStockTable();
  try {
    const row = db.prepare(`
      SELECT
        COALESCE(SUM(qty), 0) AS incoming,
        MIN(eta)              AS nextEta
      FROM IncomingStock
      WHERE DATE(eta) >= DATE('now')
        AND CAST(product_id AS TEXT) = CAST(? AS TEXT)
    `).get(String(productId));
    return {
      incoming: Number(row?.incoming || 0),
      nextEta : row?.nextEta || null,
    };
  } catch (e) {
    console.error("[db] getFutureIncomingForProduct error:", e?.message || e);
    return { incoming: 0, nextEta: null };
  }
}

export function listCategories(empresaId = null) {
  const sch = discoverCatalogSchema();
  if (!sch.ok) throw new Error(sch.reason);
  const { products, categories } = sch.tables;
  const { prodCat, prodCatName, catId, catName } = sch.cols;

  if (categories && prodCat && catId && catName) {
    const catInfo = tinfo(categories);
    const hasEmpresaCat = catInfo.some(c => c.name === "empresa_id");
    const eCatFilter = (hasEmpresaCat && empresaId != null)
      ? `WHERE c.empresa_id = ${Number(empresaId)}`
      : "";

    return db.prepare(`
      SELECT c.${catId} AS id, c.${catName} AS name, COUNT(p.${prodCat}) AS count
      FROM ${categories} c
      LEFT JOIN ${products} p ON p.${prodCat} = c.${catId}
      ${eCatFilter}
      GROUP BY c.${catId}, c.${catName}
      ORDER BY c.${catName} COLLATE NOCASE
    `).all();
  }

  if (!categories && prodCatName) {
    const prodInfo = tinfo(products);
    const hasEmpresa = prodInfo.some(c => c.name === "empresa_id");
    const eFilter = (hasEmpresa && empresaId != null)
      ? `AND empresa_id = ${Number(empresaId)}`
      : "";

    return db.prepare(`
      SELECT ${prodCatName} AS id, ${prodCatName} AS name, COUNT(*) AS count
      FROM ${products}
      WHERE 1=1 ${eFilter}
      GROUP BY ${prodCatName}
      ORDER BY ${prodCatName} COLLATE NOCASE
    `).all();
  }

  if (prodCat) {
    return db.prepare(`
      SELECT ${prodCat} AS id, 'Categoría ' || ${prodCat} AS name, COUNT(*) AS count
      FROM ${products}
      GROUP BY ${prodCat}
      ORDER BY ${prodCat}
    `).all();
  }

  const total = db.prepare(`SELECT COUNT(*) AS c FROM ${products}`).get()?.c ?? 0;
  return [{ id: "__all__", name: "Todos", count: total }];
}
export function listProductsByCategory(categoryId, { q = "", serviceId = null, role = null, roles = null, empresaId = null } = {}) {
  ensureVisibilitySchema();
  ensureIncomingStockTable();

  const sch = discoverCatalogSchema();
  if (!sch.ok) throw new Error(sch.reason);
  const { products } = sch.tables;
  const { prodId, prodName, prodCat, prodCatName, prodCode, prodPrice, prodStock } = sch.cols;

  const hasCode  = !!prodCode;
  const hasPrice = !!prodPrice;
  const hasStock = !!prodStock;

  const stockExpr = hasStock ? `COALESCE(p.${prodStock}, 0) AS stock` : `NULL AS stock`;

  let pivot = null;
  try {
    const spTbl = db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='service_products' LIMIT 1`).get();
    if (spTbl) {
      const pcols = db.prepare(`PRAGMA table_info('service_products')`).all();
      const names = new Set(pcols.map(c => String(c.name).toLowerCase()));
      if (names.has("servicioid") && names.has("productoid")) pivot = { srv: "ServicioID",  prod: "ProductoID" };
      else if (names.has("servicio_id") && names.has("producto_id")) pivot = { srv: "servicio_id", prod: "producto_id" };
      else if (names.has("service_id") && names.has("product_id"))    pivot = { srv: "service_id",  prod: "product_id"  };
    }
  } catch {}

  const cols = [
    `p.${prodId}   AS id`,
    `p.${prodName} AS name`,
    prodCat ? `p.${prodCat}  AS categoryId` : (prodCatName ? `p.${prodCatName} AS categoryId` : `'__all__' AS categoryId`),
    hasCode  ? `p.${prodCode}  AS code`  : `' ' AS code`,
    hasPrice ? `p.${prodPrice} AS price` : `NULL AS price`,
    stockExpr,
    `COALESCE(inc.incoming, 0) AS incoming`,
    `inc.nextEta AS nextEta`,
    `p.image_url AS imageUrl`
  ].join(", ");

  const normRoles = []
    .concat(roles ?? [])
    .concat(role ?? [])
    .map(r => String(r).trim().toLowerCase())
    .filter(Boolean);

  const incomingJoin = `
    LEFT JOIN (
      SELECT
        CAST(product_id AS TEXT) AS pid,
        COALESCE(SUM(CASE WHEN DATE(eta) >= DATE('now') THEN qty ELSE 0 END), 0) AS incoming,
        MIN(CASE WHEN DATE(eta) >= DATE('now') THEN eta END) AS nextEta
      FROM IncomingStock
      GROUP BY CAST(product_id AS TEXT)
    ) inc ON CAST(inc.pid AS TEXT) = CAST(p.${prodId} AS TEXT)
  `;

  const where = [];
  const params = [];
  where.push(`COALESCE(p.is_active, 1) = 1`);
  const prodInfoEmp = tinfo(products);
  if (prodInfoEmp.some(c => c.name === "empresa_id") && empresaId != null) {
    where.push(`p.empresa_id = ${Number(empresaId)}`);
  }
  if (prodCat && categoryId !== "__all__") { where.push(`p.${prodCat} = ?`); params.push(categoryId); }
  else if (!prodCat && prodCatName && categoryId !== "__all__") { where.push(`p.${prodCatName} = ?`); params.push(categoryId); }

  if (q && q.trim()) {
    // Sin acentos: el LIKE de SQLite no iguala "paño" con "PAÑO" (sólo baja
    // letras ASCII) y los insumos están cargados en mayúscula.
    const like = `%${normalizarBusqueda(q)}%`;
    if (hasCode) { where.push(`(${sinAcentosSql(`p.${prodName}`)} LIKE ? OR ${sinAcentosSql(`p.${prodCode}`)} LIKE ?)`); params.push(like, like); }
    else { where.push(`${sinAcentosSql(`p.${prodName}`)} LIKE ?`); params.push(like); }
  }

  if (serviceId && pivot) {
    where.push(`
      EXISTS (
        SELECT 1 FROM service_products sp
        WHERE CAST(sp.${pivot.srv}  AS TEXT) = CAST(? AS TEXT)
          AND CAST(sp.${pivot.prod} AS TEXT) = CAST(p.${prodId} AS TEXT)
      )
    `);
    params.push(String(serviceId));
  }
  if (!normRoles.length) {
    where.push(`1 = 0`);
  } else {
    const rolePlaceholders = normRoles.map(() => `?`).join(",");
    where.push(`
      EXISTS (
        SELECT 1
        FROM ProductRoleVisibility prv
        WHERE CAST(prv.product_id AS TEXT) = CAST(p.${prodId} AS TEXT)
          AND LOWER(prv.role) IN (${rolePlaceholders})
      )
    `);
    params.push(...normRoles);
  }

  const whereSQL = where.length ? `WHERE ${where.join(" AND ")}` : "";

  const sql = `
    SELECT ${cols}
    FROM ${products} p
    ${incomingJoin}
    ${whereSQL}
    ORDER BY p.${prodName} COLLATE NOCASE
  `;
  return db.prepare(sql).all(...params);
}

export function debugCatalogSchema() {
  const sch = discoverCatalogSchema();
  if (!sch.ok) return sch;
  const sample = db.prepare(`SELECT * FROM ${sch.tables.products} LIMIT 3`).all();
  return { ...sch, sample };
}

export function ensureStockColumn() {
  try {
    const sch = discoverCatalogSchema();
    if (!sch.ok) return;
    const products = sch.tables.products;
    const info = tinfo(products);
    const hasStock = info.some(c => String(c.name).toLowerCase() === "stock");

    if (!hasStock) {
      db.prepare(`ALTER TABLE ${products} ADD COLUMN Stock INTEGER NOT NULL DEFAULT 0`).run();
      db.prepare(`UPDATE ${products} SET Stock = 0 WHERE Stock IS NULL`).run();
      console.log(`[db] Columna 'Stock' agregada en tabla ${products}`);
    }
  } catch (e) {
    console.error("[db] ensureStockColumn error:", e?.message || e);
  }
}
export function productsMeta() {
  const sch = discoverCatalogSchema();
  if (!sch.ok) return { table: null, hasStock: false };
  const products = sch.tables.products;
  const info = tinfo(products);
  const hasStock = info.some(c => String(c.name).toLowerCase() === "stock");
  return { table: products, hasStock };
}

export function ensureStockSyncTriggers() {
}

function ensureOrdersSchema() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS Pedidos (
      PedidoID   INTEGER PRIMARY KEY AUTOINCREMENT,
      EmpleadoID INTEGER NOT NULL,
      Rol        TEXT,
      Nota       TEXT,
      Total      REAL,
      Fecha      TEXT DEFAULT (datetime('now')),
      ServicioID INTEGER NULL
    );
    CREATE TABLE IF NOT EXISTS PedidoItems (
      PedidoItemID INTEGER PRIMARY KEY AUTOINCREMENT,
      PedidoID     INTEGER NOT NULL,
      ProductoID   INTEGER NOT NULL,
      Nombre       TEXT,
      Precio       REAL,
      Cantidad     INTEGER NOT NULL,
      Subtotal     REAL,
      Codigo       TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_pedidos_servicio ON Pedidos(ServicioID);
  `);
}
ensureOrdersSchema();

// contabilizado_at marca cuándo el pedido "cuenta": aparece en admin/informes/API
// y su stock ya fue descontado. Administrativos lo setean al crear; los pedidos
// de supervisor recién al marcarse retirado. Para los pedidos YA existentes se
// rellena una única vez (al agregar la columna) con los que hoy ya cuentan
// (todo lo que no está en revisión), así ninguno desaparece ni se re-descuenta.
function ensureContabilizadoColumn() {
  try {
    const cols = db.prepare("PRAGMA table_info(Pedidos)").all().map(c => c.name.toLowerCase());
    if (!cols.includes("contabilizado_at")) {
      db.prepare("ALTER TABLE Pedidos ADD COLUMN contabilizado_at TEXT DEFAULT NULL").run();
      db.prepare(`
        UPDATE Pedidos
        SET contabilizado_at = COALESCE(Fecha, datetime('now'))
        WHERE contabilizado_at IS NULL
          AND LOWER(COALESCE(Status,'')) <> 'revision_deposito'
      `).run();
      console.log("[db] Columna 'contabilizado_at' agregada y rellenada en Pedidos existentes");
    }
  } catch (e) {
    console.warn("[db] ensureContabilizadoColumn:", e?.message || e);
  }
}
ensureContabilizadoColumn();

// Marca de control interno: el admin va tildando qué pedidos ya revisó contra
// sus insumos. No afecta el circuito del pedido ni los informes; es sólo para
// llevar el control manual.
function ensureControlColumns() {
  try {
    const cols = db.prepare("PRAGMA table_info(Pedidos)").all().map(c => c.name.toLowerCase());
    if (!cols.includes("controlado_at")) {
      db.prepare("ALTER TABLE Pedidos ADD COLUMN controlado_at TEXT DEFAULT NULL").run();
    }
    if (!cols.includes("controlado_por")) {
      db.prepare("ALTER TABLE Pedidos ADD COLUMN controlado_por INTEGER DEFAULT NULL").run();
    }
    if (!cols.includes("control_nota")) {
      db.prepare("ALTER TABLE Pedidos ADD COLUMN control_nota TEXT DEFAULT NULL").run();
    }
  } catch (e) {
    console.warn("[db] ensureControlColumns:", e?.message || e);
  }
}
ensureControlColumns();

// Control insumo por insumo: el admin va tildando cada ítem del pedido a medida
// que verifica que coincide con lo que salió. La identidad es (pedido, producto),
// igual que en v_pedido_items_neto.
function ensureItemControlTable() {
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS pedido_item_control (
        pedido_id   INTEGER NOT NULL,
        producto_id INTEGER NOT NULL,
        controlado_at  TEXT DEFAULT (datetime('now')),
        controlado_por INTEGER,
        PRIMARY KEY (pedido_id, producto_id)
      );
    `);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_pic_pedido ON pedido_item_control(pedido_id);`);
  } catch (e) {
    console.warn("[db] ensureItemControlTable:", e?.message || e);
  }
}
ensureItemControlTable();

/* ============ Entregas parciales ============
   El depósito puede despachar un pedido en varias tandas: entrega lo que tiene
   y deja el resto pendiente, sin generar un remito nuevo. `cantidad_pendiente`
   guarda cuántas unidades de esa línea todavía no salieron.
============================================== */
function ensurePendientesColumn() {
  try {
    const cols = db.prepare(`PRAGMA table_info(PedidoItems)`).all().map((c) => c.name.toLowerCase());
    if (!cols.includes("cantidad_pendiente")) {
      db.prepare(`ALTER TABLE PedidoItems ADD COLUMN cantidad_pendiente INTEGER NOT NULL DEFAULT 0`).run();
      console.log("[db] Columna 'cantidad_pendiente' agregada a PedidoItems");
    }
    // Lo que pidió el supervisor, antes de que el depósito lo ajuste. Al editar
    // un pedido se borran y reinsertan los ítems, así que sin guardar esto no
    // hay forma de saber después si la cantidad entregada fue la pedida.
    if (!cols.includes("cantidad_original")) {
      db.prepare(`ALTER TABLE PedidoItems ADD COLUMN cantidad_original INTEGER`).run();
      // En los pedidos que ya existen no se puede saber si hubo ajuste: se
      // asume que no, que es lo más prudente.
      db.prepare(`UPDATE PedidoItems SET cantidad_original = Cantidad WHERE cantidad_original IS NULL`).run();
      console.log("[db] Columna 'cantidad_original' agregada a PedidoItems");
    }
    // La parte pendiente recorre las solapas del depósito por su cuenta
    // (Pendientes -> En preparación -> Listo para retirar -> Retirado), pero
    // sigue siendo el MISMO pedido: conserva el número de remito original.
    const pc = db.prepare(`PRAGMA table_info(Pedidos)`).all().map((c) => c.name.toLowerCase());
    for (const [col, tipo] of [
      ["pendiente_status", "TEXT"],
      ["pendiente_closedat", "TEXT"],
      ["pendiente_retiro_at", "TEXT"],
      // Quién mandó el pedido a la papelera, para poder rastrearlo.
      ["deleted_por", "TEXT"],
    ]) {
      if (!pc.includes(col)) {
        db.prepare(`ALTER TABLE Pedidos ADD COLUMN ${col} ${tipo} DEFAULT NULL`).run();
        console.log(`[db] Columna '${col}' agregada a Pedidos`);
      }
    }
  } catch (e) {
    console.warn("[db] ensurePendientesColumn:", e?.message || e);
  }
}
ensurePendientesColumn();

/* ============ Legajo y DNI de los empleados ============
   Los carga el admin en el formulario de usuarios. El legajo es la clave con
   la que 360 identifica al supervisor de un servicio (integracion360.js). */
/**
 * ¿Este empleado recibe los avisos por mail?
 *
 * En Pazar los mails de los usuarios son ficticios: tienen formato válido pero
 * no son casillas de verdad, así que mandarles rebotaría. Por eso Pazar no
 * recibe avisos. Pero hay excepciones —German Marín tiene casilla real—, y
 * antes eso no se podía expresar: el bloqueo era por empresa entera.
 *
 *   NULL → lo que corresponda a su empresa (Kazaro sí, Pazar no)
 *      1 → sí, aunque sea de Pazar
 *      0 → no, aunque sea de Kazaro
 */
export function ensureEmpleadosRecibeMail() {
  try {
    const cols = tinfo("Empleados").map((c) => c.name.toLowerCase());
    if (!cols.includes("recibe_mail")) {
      db.exec(`ALTER TABLE Empleados ADD COLUMN recibe_mail INTEGER DEFAULT NULL`);
    }
  } catch (e) {
    console.error("[db] ensureEmpleadosRecibeMail error:", e?.message || e);
  }
}
ensureEmpleadosRecibeMail();

function ensureEmpleadosLegajoDni() {
  try {
    const cols = db.prepare(`PRAGMA table_info(Empleados)`).all().map((c) => c.name.toLowerCase());
    for (const col of ["legajo", "dni"]) {
      if (!cols.includes(col)) {
        db.prepare(`ALTER TABLE Empleados ADD COLUMN ${col} TEXT DEFAULT NULL`).run();
        console.log(`[db] Columna '${col}' agregada a Empleados`);
      }
    }
  } catch (e) {
    console.warn("[db] ensureEmpleadosLegajoDni:", e?.message || e);
  }
}
ensureEmpleadosLegajoDni();

/**
 * Forma comparable de un legajo: sin espacios, en mayúsculas y, si es sólo
 * números, sin ceros a la izquierda ("00123" y "123" son el mismo legajo).
 * Se guarda como lo escribió el admin; esto es sólo para comparar.
 */
export function normalizarLegajo(v) {
  const s = String(v ?? "").replace(/\s+/g, "").toUpperCase();
  if (!s) return "";
  return /^\d+$/.test(s) ? (s.replace(/^0+/, "") || "0") : s;
}

/** DNI sólo con dígitos: "30.111.222" → "30111222". Así se guarda y se compara. */
export function normalizarDni(v) {
  return String(v ?? "").replace(/\D/g, "");
}

/* ============ Foto del despacho (para la conciliación) ============
   Cuando un pedido se marca LISTO PARA RETIRAR se guarda el detalle exacto de
   ese momento. Es lo que quedó registrado como movimiento en Flexxus, así que
   la conciliación lee de acá y no cambia aunque después se edite el pedido.
   Los informes siguen leyendo el pedido vivo (estado al retirarse).
=================================================================== */
function ensureDespachoSnapshot() {
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS pedido_despacho (
        pedido_id      INTEGER PRIMARY KEY,
        fecha_despacho TEXT NOT NULL,
        servicio_id    INTEGER,
        empleado_id    INTEGER,
        rol            TEXT,
        empresa_id     INTEGER,
        total          REAL,
        creado_at      TEXT DEFAULT (datetime('now'))
      );
      CREATE TABLE IF NOT EXISTS pedido_despacho_items (
        pedido_id        INTEGER NOT NULL,
        producto_id      INTEGER NOT NULL,
        codigo           TEXT,
        nombre           TEXT,
        precio           REAL,
        cantidad         INTEGER NOT NULL,
        cantidad_inicial INTEGER,
        subtotal         REAL,
        PRIMARY KEY (pedido_id, producto_id)
      );
      CREATE INDEX IF NOT EXISTS idx_pdi_pedido ON pedido_despacho_items(pedido_id);
      CREATE INDEX IF NOT EXISTS idx_pd_fecha   ON pedido_despacho(fecha_despacho);
    `);

    // CREATE TABLE IF NOT EXISTS no toca una tabla que ya existe: en las bases
    // donde la tabla se creó antes de sumar cantidad_inicial, la columna faltaba
    // y la consulta del detalle fallaba (el listado de artículos sí andaba,
    // porque no la usa). Se agrega acá.
    const colsItems = db.prepare(`PRAGMA table_info(pedido_despacho_items)`).all().map((c) => c.name.toLowerCase());
    if (!colsItems.includes("cantidad_inicial")) {
      db.prepare(`ALTER TABLE pedido_despacho_items ADD COLUMN cantidad_inicial INTEGER`).run();
      db.prepare(`UPDATE pedido_despacho_items SET cantidad_inicial = cantidad WHERE cantidad_inicial IS NULL`).run();
      console.log("[db] Columna 'cantidad_inicial' agregada a pedido_despacho_items");
    }

    // Entregas parciales: un pedido puede despacharse en varias tandas. Cada
    // ítem guarda en qué entrega salió y con qué fecha, porque en Flexxus cada
    // tanda es un movimiento distinto. La clave pasa a incluir el número de
    // entrega para que un mismo producto pueda salir en dos.
    if (!colsItems.includes("numero")) {
      db.exec(`
        CREATE TABLE pedido_despacho_items_new (
          pedido_id        INTEGER NOT NULL,
          numero           INTEGER NOT NULL DEFAULT 1,
          producto_id      INTEGER NOT NULL,
          codigo           TEXT,
          nombre           TEXT,
          precio           REAL,
          cantidad         INTEGER NOT NULL,
          cantidad_inicial INTEGER,
          subtotal         REAL,
          fecha_despacho   TEXT,
          PRIMARY KEY (pedido_id, numero, producto_id)
        );
        INSERT INTO pedido_despacho_items_new
          (pedido_id, numero, producto_id, codigo, nombre, precio, cantidad, cantidad_inicial, subtotal, fecha_despacho)
          SELECT i.pedido_id, 1, i.producto_id, i.codigo, i.nombre, i.precio, i.cantidad,
                 i.cantidad_inicial, i.subtotal, d.fecha_despacho
          FROM pedido_despacho_items i
          LEFT JOIN pedido_despacho d ON d.pedido_id = i.pedido_id;
        DROP TABLE pedido_despacho_items;
        ALTER TABLE pedido_despacho_items_new RENAME TO pedido_despacho_items;
        CREATE INDEX IF NOT EXISTS idx_pdi_pedido ON pedido_despacho_items(pedido_id);
        CREATE INDEX IF NOT EXISTS idx_pdi_fecha  ON pedido_despacho_items(fecha_despacho);
      `);
      console.log("[db] pedido_despacho_items migrada para soportar entregas parciales");
    }

    // Backfill: los pedidos históricos ya despachados no tienen foto. Se arma
    // con su detalle actual y la fecha que haya (listo para retirar, o retiro).
    const pendientes = db.prepare(`
      SELECT p.PedidoID AS id,
             COALESCE(NULLIF(TRIM(p.closedat),''), p.retiro_at) AS fecha
      FROM Pedidos p
      WHERE COALESCE(NULLIF(TRIM(p.closedat),''), p.retiro_at) IS NOT NULL
        AND p.deleted_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM pedido_despacho d WHERE d.pedido_id = p.PedidoID)
    `).all();
    for (const p of pendientes) {
      try { snapshotDespacho(p.id, p.fecha); } catch { /* sigue con los demás */ }
    }
    if (pendientes.length) {
      console.log(`[db] Foto de despacho generada para ${pendientes.length} pedidos ya despachados`);
    }
  } catch (e) {
    console.warn("[db] ensureDespachoSnapshot:", e?.message || e);
  }
}

/**
 * Guarda (o regraba) la foto del despacho de un pedido con su detalle actual.
 * Se llama al marcarlo listo para retirar. `fecha` permite fijar la del backfill.
 */
export function snapshotDespacho(pedidoId, fecha = null) {
  const id = Number(pedidoId);
  const ped = db.prepare(
    `SELECT PedidoID, ServicioID, EmpleadoID, Rol, empresa_id, Total, closedat, retiro_at
     FROM Pedidos WHERE PedidoID = ?`
  ).get(id);
  if (!ped) return { ok: false, error: "Pedido no encontrado" };

  // Si ya había foto (el pedido se despachó y ahora se está corrigiendo), se
  // conserva la FECHA original del despacho: el movimiento en Flexxus quedó ese
  // día, aunque la corrección se haga después.
  const previa = db.prepare(`SELECT fecha_despacho FROM pedido_despacho WHERE pedido_id = ?`).get(id);
  // Siempre en el formato de la base ("YYYY-MM-DD HH:MM:SS"): si se guarda en
  // ISO, la "T" rompe las comparaciones de rango por texto.
  const normFecha = (v) => {
    const s = String(v ?? "").trim();
    return s ? s.slice(0, 19).replace("T", " ") : null;
  };
  const cuando = normFecha(fecha)
    || normFecha(previa?.fecha_despacho)
    || normFecha(ped.closedat)
    || normFecha(ped.retiro_at)
    || new Date().toISOString().slice(0, 19).replace("T", " ");

  // Y se conserva la cantidad de la PRIMERA foto, para saber qué se había
  // registrado al despachar y qué quedó después de corregir.
  const iniciales = new Map(
    db.prepare(`SELECT producto_id, COALESCE(cantidad_inicial, cantidad) AS ini FROM pedido_despacho_items WHERE pedido_id = ? AND numero = 1`)
      .all(id).map((r) => [Number(r.producto_id), Number(r.ini)])
  );

  // Sólo se fotografía lo que REALMENTE sale: lo pendiente no se despachó.
  const items = db.prepare(
    `SELECT ProductoID AS pid, MAX(Codigo) AS codigo, MAX(Nombre) AS nombre,
            MAX(Precio) AS precio,
            COALESCE(SUM(Cantidad),0) - COALESCE(SUM(cantidad_pendiente),0) AS cantidad,
            (COALESCE(SUM(Cantidad),0) - COALESCE(SUM(cantidad_pendiente),0)) * COALESCE(MAX(Precio),0) AS subtotal
     FROM PedidoItems WHERE PedidoID = ? GROUP BY ProductoID`
  ).all(id);

  const tx = db.transaction(() => {
    db.prepare(`DELETE FROM pedido_despacho_items WHERE pedido_id = ? AND numero = 1`).run(id);
    db.prepare(
      `INSERT INTO pedido_despacho (pedido_id, fecha_despacho, servicio_id, empleado_id, rol, empresa_id, total)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(pedido_id) DO UPDATE SET
         fecha_despacho = excluded.fecha_despacho, servicio_id = excluded.servicio_id,
         empleado_id = excluded.empleado_id, rol = excluded.rol,
         empresa_id = excluded.empresa_id, total = excluded.total`
    ).run(id, cuando, ped.ServicioID ?? null, ped.EmpleadoID ?? null, ped.Rol ?? null, ped.empresa_id ?? null, Number(ped.Total || 0));

    const ins = db.prepare(
      `INSERT INTO pedido_despacho_items (pedido_id, numero, producto_id, codigo, nombre, precio, cantidad, cantidad_inicial, subtotal, fecha_despacho)
       VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const it of items) {
      if (Number(it.cantidad) <= 0) continue;
      const ini = iniciales.has(Number(it.pid)) ? iniciales.get(Number(it.pid)) : Number(it.cantidad || 0);
      ins.run(id, it.pid, it.codigo || "", it.nombre || "", Number(it.precio || 0),
        Number(it.cantidad || 0), ini, Number(it.subtotal || 0), cuando);
    }
  });
  tx();
  return { ok: true, items: items.length, fecha: cuando };
}

/**
 * Registra una entrega ADICIONAL de un pedido: los pendientes que ahora sí
 * salen. Se guarda como una entrega nueva (numero 2, 3, ...) con su propia
 * fecha, porque en Flexxus es un movimiento aparte. El remito no cambia: sigue
 * siendo el mismo pedido.
 *
 * @param {number} pedidoId
 * @param {Array<{productId:number, cantidad:number}>} entregados
 */
/**
 * Borra un pedido (borrado suave: queda en la base con deleted_at, se puede
 * recuperar). Si el pedido ya había descontado stock, se lo devuelve: se está
 * borrando como si nunca hubiera existido, así que el material vuelve.
 * Deja de contar en informes, pedidos y control de despachos.
 */
/** Tablas que cuelgan de un pedido. Se limpian al borrarlo definitivamente. */
const TABLAS_DEL_PEDIDO = [
  ["PedidoItems", "PedidoID"],
  ["pedido_despacho", "pedido_id"],
  ["pedido_despacho_items", "pedido_id"],
  ["pedido_item_control", "pedido_id"],
  ["warehouse_movements", "pedido_id"],
  ["PedidoRecordatorios", "pedido_id"],
  ["devoluciones", "pedido_id"],
];

/** Pedidos en la papelera: borrados, todavía recuperables. */
export function listDeletedOrders(empresaId, limite = 200) {
  try {
    const filas = db.prepare(`
      SELECT p.PedidoID AS id, p.EmpleadoID AS empleadoId, p.ServicioID AS servicioId,
             p.Rol AS rol, p.Total AS total, p.Fecha AS fecha, p.Status AS status,
             p.retiro_at AS retiroAt, p.contabilizado_at AS contabilizadoAt,
             p.deleted_at AS borradoAt, p.deleted_por AS borradoPor,
             (SELECT COUNT(*) FROM PedidoItems i WHERE i.PedidoID = p.PedidoID) AS items,
             (SELECT COALESCE(SUM(i.Cantidad),0) FROM PedidoItems i WHERE i.PedidoID = p.PedidoID) AS unidades
      FROM Pedidos p
      WHERE p.deleted_at IS NOT NULL AND p.empresa_id = ?
      ORDER BY p.deleted_at DESC
      LIMIT ?
    `).all(Number(empresaId), Number(limite));
    return { ok: true, pedidos: filas };
  } catch (e) {
    return { ok: false, error: e?.message || "No se pudo leer la papelera" };
  }
}

/**
 * Saca un pedido de la papelera. Si había descontado stock, se lo vuelve a
 * descontar (el borrado se lo había devuelto) y se rehace su registro en el
 * control de despachos.
 */
export function restoreOrder(pedidoId, empresaId) {
  const id = Number(pedidoId);
  const ped = db.prepare(
    `SELECT PedidoID, empresa_id, contabilizado_at, deleted_at, Fecha, ServicioID FROM Pedidos WHERE PedidoID = ?`
  ).get(id);
  if (!ped) return { ok: false, error: "Pedido no encontrado" };
  if (!ped.deleted_at) return { ok: false, error: "Ese pedido no está borrado" };
  if (empresaId != null && ped.empresa_id != null && Number(ped.empresa_id) !== Number(empresaId)) {
    return { ok: false, error: "Pedido no encontrado" };
  }

  let descontado = 0, descubierto = null;
  const yaDescontado = descontoStock(ped);

  db.prepare(`UPDATE Pedidos SET deleted_at = NULL, deleted_por = NULL WHERE PedidoID = ?`).run(id);

  if (yaDescontado) {
    const entregado = db.prepare(
      `SELECT ProductoID AS pid, MAX(Nombre) AS nombre,
              COALESCE(SUM(Cantidad),0) - COALESCE(SUM(cantidad_pendiente),0) AS cant
       FROM PedidoItems WHERE PedidoID = ? GROUP BY ProductoID`
    ).all(id).filter((r) => Number(r.cant) > 0);

    if (entregado.length) {
      // El material ya había salido: se descuenta aunque el stock no alcance,
      // y se informa qué quedó en descubierto para regularizarlo.
      const r = applyOrderStockDelta(
        id,
        entregado.map((e) => ({ productId: Number(e.pid), delta: Number(e.cant), nombre: e.nombre })),
        { permitirNegativo: true },
      );
      descontado = entregado.reduce((s, e) => s + Number(e.cant), 0);
      descubierto = r.descubierto || null;
    }
    try { snapshotDespacho(id); } catch { /* se regenera sola al consultar */ }
  }

  return { ok: true, stockDescontado: descontado, descubierto };
}

/** Borrado DEFINITIVO: saca el pedido y todo lo que cuelga de él. No se recupera. */
export function hardDeleteOrder(pedidoId, empresaId) {
  const id = Number(pedidoId);
  const ped = db.prepare(`SELECT PedidoID, empresa_id, deleted_at FROM Pedidos WHERE PedidoID = ?`).get(id);
  if (!ped) return { ok: false, error: "Pedido no encontrado" };
  if (empresaId != null && ped.empresa_id != null && Number(ped.empresa_id) !== Number(empresaId)) {
    return { ok: false, error: "Pedido no encontrado" };
  }
  // Sólo se borra definitivamente lo que ya está en la papelera: obliga a pasar
  // por el borrado recuperable primero.
  if (!ped.deleted_at) return { ok: false, error: "Primero hay que borrarlo (queda en la papelera)" };

  const borradas = {};
  const tx = db.transaction(() => {
    for (const [tabla, col] of TABLAS_DEL_PEDIDO) {
      try {
        const r = db.prepare(`DELETE FROM "${tabla}" WHERE ${col} = ?`).run(id);
        if (r.changes) borradas[tabla] = r.changes;
      } catch { /* la tabla puede no existir en esta base */ }
    }
    db.prepare(`DELETE FROM Pedidos WHERE PedidoID = ?`).run(id);
  });

  try { tx(); }
  catch (e) { return { ok: false, error: e?.message || "No se pudo borrar definitivamente" }; }

  return { ok: true, borradas };
}

/**
 * ¿Este pedido descontó stock al contarse? Los de Río Cuarto cuentan al crearse
 * sin tocar stock y quedan con contabilizado_at = Fecha (CONTAR_RIO_CUARTO); los
 * que confirmó el depósito antes del 16/11/2026 sí descontaron y tienen otra fecha.
 */
function descontoStock(ped) {
  if (!String(ped?.contabilizado_at ?? "").trim()) return false;
  const contadoAlCrearse = ped.contabilizado_at === ped.Fecha
    && idsServiciosFueraDeDeposito(ped.empresa_id ?? 1).has(Number(ped.ServicioID));
  return !contadoAlCrearse;
}

export function softDeleteOrder(pedidoId, empresaId, usuario = null) {
  const id = Number(pedidoId);
  const ped = db.prepare(
    `SELECT PedidoID, empresa_id, contabilizado_at, retiro_at, deleted_at, Total, Fecha, ServicioID
     FROM Pedidos WHERE PedidoID = ?`
  ).get(id);
  if (!ped) return { ok: false, error: "Pedido no encontrado" };
  if (ped.deleted_at) return { ok: false, error: "El pedido ya estaba borrado" };
  if (empresaId != null && ped.empresa_id != null && Number(ped.empresa_id) !== Number(empresaId)) {
    return { ok: false, error: "Pedido no encontrado" };
  }

  const yaDescontado = descontoStock(ped);
  let stockDevuelto = 0;

  const tx = db.transaction(() => {
    if (yaDescontado) {
      // Delta negativo = devolver al stock. Sólo lo que había salido: lo que
      // quedó pendiente nunca se descontó.
      const entregado = db.prepare(
        `SELECT ProductoID AS pid, MAX(Nombre) AS nombre,
                COALESCE(SUM(Cantidad),0) - COALESCE(SUM(cantidad_pendiente),0) AS cant
         FROM PedidoItems WHERE PedidoID = ? GROUP BY ProductoID`
      ).all(id).filter((r) => Number(r.cant) > 0);

      if (entregado.length) {
        const r = applyOrderStockDelta(
          id,
          entregado.map((e) => ({ productId: Number(e.pid), delta: -Number(e.cant), nombre: e.nombre })),
        );
        if (!r.ok) throw new Error(r.error || "No se pudo devolver el stock");
        stockDevuelto = entregado.reduce((s, e) => s + Number(e.cant), 0);
      }
    }

    // El pedido sale del control de despachos junto con sus entregas.
    try { db.prepare(`DELETE FROM pedido_despacho_items WHERE pedido_id = ?`).run(id); } catch {}
    try { db.prepare(`DELETE FROM pedido_despacho WHERE pedido_id = ?`).run(id); } catch {}

    db.prepare(`UPDATE Pedidos SET deleted_at = datetime('now'), deleted_por = ? WHERE PedidoID = ?`)
      .run(usuario ? String(usuario) : null, id);
  });

  try { tx(); }
  catch (e) { return { ok: false, error: e?.message || "No se pudo borrar el pedido" }; }

  return { ok: true, stockDevuelto, habiaDescontado: yaDescontado };
}

export function registrarEntregaPendientes(pedidoId, entregados, opciones = {}) {
  // `bajarPendiente: false` deja el pendiente marcado: se usa al pasar a "listo
  // para retirar", donde ya hay movimiento en Flexxus pero el material todavía
  // no se llevó. Se limpia recién al retirarse.
  const { bajarPendiente = true, fecha = null } = opciones;
  const id = Number(pedidoId);
  const ped = db.prepare(
    `SELECT PedidoID, ServicioID, EmpleadoID, Rol, empresa_id, Total FROM Pedidos WHERE PedidoID = ?`
  ).get(id);
  if (!ped) return { ok: false, error: "Pedido no encontrado" };

  const lista = (entregados || [])
    .map((e) => ({ pid: Number(e.productId), cant: Math.trunc(Number(e.cantidad) || 0) }))
    .filter((e) => Number.isFinite(e.pid) && e.pid > 0 && e.cant > 0);
  if (!lista.length) return { ok: false, error: "No hay cantidades para entregar" };

  const cuando = fecha || new Date().toISOString().slice(0, 19).replace("T", " ");
  const proximo = db.prepare(
    `SELECT COALESCE(MAX(numero),0) + 1 AS n FROM pedido_despacho_items WHERE pedido_id = ?`
  ).get(id).n;

  const tx = db.transaction(() => {
    // La cabecera de la foto tiene que existir (pedidos viejos podrían no tenerla)
    db.prepare(
      `INSERT INTO pedido_despacho (pedido_id, fecha_despacho, servicio_id, empleado_id, rol, empresa_id, total)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(pedido_id) DO NOTHING`
    ).run(id, cuando, ped.ServicioID ?? null, ped.EmpleadoID ?? null, ped.Rol ?? null,
      ped.empresa_id ?? null, Number(ped.Total || 0));

    const ins = db.prepare(
      `INSERT INTO pedido_despacho_items
         (pedido_id, numero, producto_id, codigo, nombre, precio, cantidad, cantidad_inicial, subtotal, fecha_despacho)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    const bajaPendiente = db.prepare(
      `UPDATE PedidoItems SET cantidad_pendiente = MAX(0, cantidad_pendiente - ?)
       WHERE PedidoID = ? AND ProductoID = ?`
    );

    for (const it of lista) {
      const info = db.prepare(
        `SELECT MAX(Codigo) AS codigo, MAX(Nombre) AS nombre, MAX(Precio) AS precio
         FROM PedidoItems WHERE PedidoID = ? AND ProductoID = ?`
      ).get(id, it.pid) || {};
      const precio = Number(info.precio || 0);
      ins.run(id, proximo, it.pid, info.codigo || "", info.nombre || "", precio,
        it.cant, it.cant, it.cant * precio, cuando);
      if (bajarPendiente) bajaPendiente.run(it.cant, id, it.pid);
    }
  });
  tx();
  return { ok: true, entrega: proximo, fecha: cuando, items: lista.length };
}

ensureDespachoSnapshot();

// Vistas de "neto de devoluciones": una devolución APROBADA descuenta lo que
// realmente consumió el servicio. Informes, panel de pedidos y API leen de acá
// para no mostrar de más cuando un pedido tuvo devolución. La devolución se
// imputa al pedido original (y por lo tanto al mes del pedido), no a la fecha
// en que se aprobó.
function ensureDevolucionesViews() {
  try {
    // La tabla la crea la migración; se asegura acá para que las vistas no
    // queden apuntando a algo inexistente en bases nuevas.
    db.exec(`
      CREATE TABLE IF NOT EXISTS devoluciones (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        pedido_id INTEGER NOT NULL,
        producto_id INTEGER NOT NULL,
        cantidad INTEGER NOT NULL,
        motivo TEXT,
        empresa_id INTEGER,
        solicitante_id INTEGER,
        aprobador_id INTEGER,
        estado TEXT NOT NULL DEFAULT 'pendiente',
        fecha_solicitud TEXT NOT NULL DEFAULT (datetime('now')),
        fecha_resolucion TEXT
      );
    `);

    // Dos clases de devolución, decididas con el usuario (01/10/2026):
    //   · "no_usado"   → lo que no se llegó a usar (bolsas de más): vuelve al
    //     stock Y se descuenta del consumo del servicio. Salen 500, vuelven
    //     200, consumió 300.
    //   · "retornable" → lo que va y vuelve entero (tachos, contenedores):
    //     vuelve al stock pero NO se descuenta, porque el servicio igual lo
    //     usó esos días. Si se descontara, el informe mostraría 0 y parecería
    //     que nunca lo pidió.
    //
    // Y una tercera, decidida el 13/10/2026: "usado" → el envase volvió
    // ABIERTO o el textil volvió sucio. Vuelve al stock (se puede usar en otro
    // lado) pero TAMPOCO se descuenta: el costo queda en el servicio que lo
    // abrió. Es el criterio del rubro, donde un envase abierto no se acepta en
    // devolución. Sale de haber encontrado $83.261 acreditados en el pedido
    // #0001327 por bidones empezados, más $226.512 en textiles usados.
    //
    // Por eso las vistas de neto sólo restan las de tipo "no_usado". Lo ya
    // cargado sigue siendo "no_usado", así que ningún pedido viejo cambia de
    // monto: el criterio nuevo rige de acá en adelante.
    const colsDev = tinfo("devoluciones").map((c) => c.name);
    if (!colsDev.includes("tipo")) {
      db.exec(`ALTER TABLE devoluciones ADD COLUMN tipo TEXT NOT NULL DEFAULT 'no_usado'`);
    }

    // Se recrean siempre, así un cambio de definición se aplica en el deploy.
    //
    // OJO: toda vista que se cree acá abajo tiene que estar en esta lista. Si
    // falta, el segundo arranque falla con "view ... already exists", la
    // excepción corta el resto del bloque y las vistas que venían DESPUÉS
    // quedan sin crear. Pasó el 13/10/2026 con v_equipamiento_prestado:
    // producción se quedó sin v_pedido_items_neto ni v_pedidos_neto, que son
    // las que usan los informes y los totales de los pedidos.
    // Contenedores (tachos, cestos): se computan aunque vuelvan, porque se
    // usaron. Cambia el criterio del 13/10 SÓLO para esos insumos y sólo para
    // pedidos desde la fecha guardada: lo ya cerrado no se toca. Decidido con
    // el usuario el 11/12/2026; los otros "va y vuelve" (palas, baldes, carros)
    // siguen igual: se computa lo que no volvió.
    if (!tinfo("Productos").some((c) => c.name.toLowerCase() === "computa_siempre_desde")) {
      db.exec(`ALTER TABLE Productos ADD COLUMN computa_siempre_desde TEXT DEFAULT NULL`);
      db.prepare(`UPDATE Productos SET computa_siempre_desde = '2026-12-11 03:00:00'
        WHERE empresa_id = 1 AND retornable = 1
          AND TRIM(Code) IN ('01053','01721','100000469','100000468','01958','01981','01187','229','231')`).run();
    }

    for (const v of ["v_pedidos_neto", "v_pedido_items_neto",
                     "v_equipamiento_prestado", "v_devoluciones_aprobadas"]) {
      db.exec(`DROP VIEW IF EXISTS ${v};`);
    }

    db.exec(`
      CREATE VIEW v_devoluciones_aprobadas AS
        SELECT pedido_id, producto_id, COALESCE(SUM(cantidad),0) AS devuelto
        FROM devoluciones
        WHERE LOWER(COALESCE(estado,'')) = 'aprobada'
          -- Lo que NO está acá se le cobra al servicio: 'usado' lo gastó y
          -- 'roto' lo rompió. 'casi_lleno' sí descuenta aunque vaya a
          -- remanentes: dónde entra la mercadería y a quién se le cobra son
          -- dos cosas distintas.
          AND LOWER(COALESCE(tipo,'no_usado')) NOT IN ('retornable', 'usado', 'roto')
        GROUP BY pedido_id, producto_id;
    `);

    // Equipamiento que se prestó y volvió. Las UNIDADES siguen contando como
    // usadas —si fueron 10 cestos al evento, el servicio usó 10—, pero su
    // PLATA no es consumo: el cesto es nuestro y volvió. Mezclarlas deformaba
    // los informes: SE - AIRBAG figuraba con $1.539.386 de consumo cuando
    // $1.418.336 eran 20 cestos que volvieron al depósito, o sea el 92%.
    // Decidido con el usuario el 13/10/2026.
    db.exec(`
      CREATE VIEW v_equipamiento_prestado AS
        SELECT d.pedido_id, d.producto_id,
               -- Lo que volvió físicamente.
               COALESCE(SUM(d.cantidad),0) AS prestado,
               -- De eso, lo que NO se cobra. Un contenedor de un pedido desde
               -- su fecha volvió igual, pero se computa: acá queda en 0.
               CASE WHEN MAX(p.computa_siempre_desde) IS NOT NULL
                         AND datetime(MAX(x.Fecha)) >= datetime(MAX(p.computa_siempre_desde))
                    THEN 0 ELSE COALESCE(SUM(d.cantidad),0) END AS prestado_sin_cargo
        FROM devoluciones d
        LEFT JOIN Productos p ON p.ProductID = d.producto_id
        LEFT JOIN Pedidos x ON x.PedidoID = d.pedido_id
        WHERE LOWER(COALESCE(d.estado,'')) = 'aprobada'
          AND LOWER(COALESCE(d.tipo,'')) = 'retornable'
        GROUP BY d.pedido_id, d.producto_id;
    `);

    // Un ítem por (pedido, producto) con la cantidad y el subtotal ya netos.
    // Se agrupa porque un mismo producto puede estar en más de una fila del
    // pedido, y la devolución se registra por producto.
    db.exec(`
      CREATE VIEW v_pedido_items_neto AS
        SELECT
          i.PedidoID   AS PedidoID,
          i.ProductoID AS ProductoID,
          MIN(i.Nombre) AS Nombre,
          MIN(i.Codigo) AS Codigo,
          COALESCE(MAX(i.Precio),0) AS Precio,
          COALESCE(SUM(i.Cantidad),0) AS CantidadOriginal,
          COALESCE(MAX(d.devuelto),0) AS Devuelto,
          -- Lo que quedó pendiente de entregar todavía no salió del depósito,
          -- así que no cuenta como consumido: se descuenta igual que una devolución.
          COALESCE(SUM(i.cantidad_pendiente),0) AS Pendiente,
          -- Unidades que el servicio usó. El equipamiento prestado SÍ cuenta
          -- acá: si pidió 10 cestos y los devolvió, los usó esos días.
          MAX(0, COALESCE(SUM(i.Cantidad),0) - COALESCE(SUM(i.cantidad_pendiente),0) - COALESCE(MAX(d.devuelto),0)) AS Cantidad,
          -- De esas unidades, cuántas son equipamiento que volvió.
          MIN(
            COALESCE(MAX(r.prestado_sin_cargo),0),
            MAX(0, COALESCE(SUM(i.Cantidad),0) - COALESCE(SUM(i.cantidad_pendiente),0) - COALESCE(MAX(d.devuelto),0))
          ) AS Prestado,
          -- Plata del equipamiento prestado. Se informa aparte y NO es consumo.
          MIN(
            COALESCE(MAX(r.prestado_sin_cargo),0),
            MAX(0, COALESCE(SUM(i.Cantidad),0) - COALESCE(SUM(i.cantidad_pendiente),0) - COALESCE(MAX(d.devuelto),0))
          ) * COALESCE(MAX(i.Precio),0) AS MontoPrestado,
          -- Lo que de verdad se gastó: las unidades usadas menos el
          -- equipamiento que volvió, por el precio.
          MAX(0,
            MAX(0, COALESCE(SUM(i.Cantidad),0) - COALESCE(SUM(i.cantidad_pendiente),0) - COALESCE(MAX(d.devuelto),0))
            - COALESCE(MAX(r.prestado_sin_cargo),0)
          ) * COALESCE(MAX(i.Precio),0) AS Subtotal
        FROM PedidoItems i
        LEFT JOIN v_devoluciones_aprobadas d
          ON d.pedido_id = i.PedidoID AND d.producto_id = i.ProductoID
        LEFT JOIN v_equipamiento_prestado r
          ON r.pedido_id = i.PedidoID AND r.producto_id = i.ProductoID
        GROUP BY i.PedidoID, i.ProductoID;
    `);

    // Total del pedido neto de devoluciones (y cuánto se devolvió, valorizado).
    db.exec(`
      CREATE VIEW v_pedidos_neto AS
        SELECT
          p.PedidoID AS PedidoID,
          COALESCE(p.Total,0) AS TotalOriginal,
          COALESCE((
            SELECT SUM(d.devuelto * COALESCE(i.Precio,0))
            FROM v_devoluciones_aprobadas d
            JOIN v_pedido_items_neto i
              ON i.PedidoID = d.pedido_id AND i.ProductoID = d.producto_id
            WHERE d.pedido_id = p.PedidoID
          ),0) AS MontoDevuelto,
          COALESCE((
            SELECT SUM(i.MontoPrestado) FROM v_pedido_items_neto i
            WHERE i.PedidoID = p.PedidoID
          ),0) AS EquipamientoPrestado,
          -- Sumado desde los ítems, no restado de Pedidos.Total.
          --
          -- Restando se olvidaba lo PENDIENTE de entregar: el total informaba
          -- mercadería que nunca salió del depósito, mientras los ítems sí la
          -- descontaban. El total no cerraba con la suma de sus propias
          -- líneas. Medido el 15/10/2026 en producción: 17 pedidos de 1137 y
          -- $1.141.913 de más, el peor informaba $616.526 contra $273.590.
          --
          -- Subtotal ya viene neto de pendiente, devoluciones y equipamiento,
          -- así que sumarlo deja todo coherente de una.
          COALESCE((
            SELECT SUM(i.Subtotal) FROM v_pedido_items_neto i
            WHERE i.PedidoID = p.PedidoID
          ),0) AS TotalNeto
        FROM Pedidos p;
    `);
  } catch (e) {
    console.warn("[db] ensureDevolucionesViews:", e?.message || e);
  }
}
ensureDevolucionesViews();
try { ensureMarcasUnidades(db); } catch (e) { console.warn("[db] ensureMarcasUnidades:", e?.message || e); }

// Meses de cobertura según el consumo neto de los últimos 90 días (ver /deposito/stock-critico).
export function stockCritico(empresaId, meses = 2) {
  const filas = db.prepare(`
    SELECT p.ProductID            AS productId,
           p.Code                 AS code,
           p.ProductName          AS name,
           COALESCE(p.Stock, 0)   AS stock,
           COALESCE(c.cant, 0)    AS consumo90
      FROM Productos p
      LEFT JOIN (
             SELECT i.ProductoID AS pid, SUM(i.Cantidad) AS cant
               FROM v_pedido_items_neto i
               JOIN Pedidos d ON d.PedidoID = i.PedidoID
              WHERE d.deleted_at IS NULL
                AND d.empresa_id = @empresaId
                AND datetime(d.Fecha, '-3 hours') >= datetime('now', '-90 days')
              GROUP BY i.ProductoID
           ) c ON c.pid = p.ProductID
     WHERE p.empresa_id = @empresaId
       AND COALESCE(p.is_active, 1) = 1
  `).all({ empresaId });

  const items = filas
    .map((r) => {
      const porMes = Number(r.consumo90) / 3;
      return {
        productId: r.productId,
        code: r.code ? String(r.code).trim() : "",
        name: r.name,
        stock: Number(r.stock),
        porMes: Math.round(porMes),
        // Sin consumo no hay cobertura que calcular: no es que esté sobrado,
        // es que no sabemos. Va aparte, no mezclado con los que se quiebran.
        meses: porMes > 0 ? Number(r.stock) / porMes : null,
        // Stock sembrado en su momento para que nada frenara los pedidos.
        // Se marca en vez de taparlo: el número existe pero no es real.
        dudoso: Number(r.stock) >= 10000,
      };
    })
    .filter((x) => x.meses !== null && x.meses <= meses)
    .sort((a, b) => a.meses - b.meses);

  return { items, sinConsumo: filas.filter((r) => Number(r.consumo90) <= 0).length };
}

/**
 * Ítems y totales netos de varios pedidos, con UNA sola pasada por la vista.
 * Pedirlos de a uno recorría todos los pedidos de la base cada vez: 50 pedidos
 * tardaban segundos y, como SQLite es sincrónico, frenaban a toda la app.
 * Devuelve Map(id → { items, montoDevuelto, totalNeto }).
 */
export function netosDePedidos(ids) {
  const netos = new Map(ids.map((id) => [Number(id), { items: [], montoDevuelto: 0, totalNeto: 0 }]));
  const filas = db.prepare(`
    SELECT n.PedidoID AS pedidoId, n.ProductoID AS productoId, n.Codigo AS codigo, n.Nombre AS nombre,
           n.Precio AS precio, n.CantidadOriginal AS cantidadOriginal, n.Devuelto AS devuelto,
           n.Cantidad AS cantidad, n.Subtotal AS subtotal, (c.pedido_id IS NOT NULL) AS controlado
      FROM v_pedido_items_neto n
      LEFT JOIN pedido_item_control c ON c.pedido_id = n.PedidoID AND c.producto_id = n.ProductoID
     WHERE n.PedidoID IN (SELECT value FROM json_each(?))
     ORDER BY n.Nombre COLLATE NOCASE
  `).all(JSON.stringify([...netos.keys()]));
  for (const f of filas) {
    const p = netos.get(Number(f.pedidoId));
    p.items.push(f);
    // Las mismas cuentas de v_pedidos_neto.
    p.montoDevuelto += Number(f.devuelto) * Number(f.precio);
    p.totalNeto += Number(f.subtotal);
  }
  return netos;
}
ensureVisibilitySchema();
ensureServiceProductsPivot();
ensureIncomingStockTable();
ensureFlexxusOutbox(db);
ensurePicking(db);

export function getProductById(productId) {
  const sch = discoverCatalogSchema();
  if (!sch.ok) return null;
  const { products } = sch.tables;
  const { prodId, prodName, prodPrice, prodCode, prodStock } = sch.cols;

  const priceExpr = prodPrice ? `p.${prodPrice} AS Precio` : `NULL AS Precio`;
  const codeExpr  = prodCode  ? `p.${prodCode}  AS Code`   : `NULL AS Code`;
  const stockExpr = prodStock ? `COALESCE(p.${prodStock}, 0) AS stock` : `NULL AS stock`;

  const sql = `
    SELECT
      p.${prodId} AS id,
      p.${prodName} AS name,
      ${priceExpr},
      ${codeExpr},
      ${stockExpr},
      1 AS is_active
    FROM ${products} p
    WHERE CAST(p.${prodId} AS TEXT) = CAST(? AS TEXT)
    LIMIT 1
  `;
  return db.prepare(sql).get(productId) || null;
}

function resolveServicesTable() {
  const table = "Servicios";
  const info = tinfo(table);
  const idCol = pickCol(info, ["ServiciosID","ServicioID","IdServicio","ID","Id","id"]) || (info.find(c => c.pk === 1)?.name) || "ServiciosID";
  const nameCol = pickCol(info, ["ServicioNombre","Nombre","Servicio","Descripcion","Detalle","Titulo","NombreServicio"]) || "ServicioNombre";
  const nameExpr = `COALESCE(NULLIF(TRIM(s.${nameCol}), ''), CAST(s.${idCol} AS TEXT))`;
  return { table, idCol, nameExpr, nameCol };
}

export function getServiceById(serviceId) {
  try {
    const spec = resolveServicesTable();
    const row = db.prepare(`
      SELECT s.${spec.idCol} AS id,
             ${spec.nameExpr} AS name
      FROM ${spec.table} s
      WHERE CAST(s.${spec.idCol} AS TEXT) = CAST(? AS TEXT)
      LIMIT 1
    `).get(serviceId);
    if (!row) return null;
    return { id: Number(row.id), name: String(row.name) };
  } catch {
    return null;
  }
}

// Desde este día el pedido de supervisor pasa por la revisión del depósito y
// recién se contabiliza al retirarse. Antes se contabilizaba al crearse, así
// que los pedidos viejos quedaron "abiertos" o "listos" para siempre aunque
// ya estaban contados como entregados. Verificado en producción: el último
// pedido contabilizado al crearse es el #622 (30/07/2026) y el primero sin
// contabilizar es el #632 (01/08/2026).
export const INICIO_FLUJO_REVISION = "2026-08-01 00:00:00";

// Categorías que se manejan aparte del circuito normal de insumos: tienen su
// propio informe y NO consumen el presupuesto del servicio.
export const CATEGORIAS_SEPARADAS = ["Uniformes"];

/** IDs de producto que pertenecen a una categoría separada (Uniformes). */
export function getProductIdsCategoriasSeparadas() {
  try {
    const norm = (s) => String(s || "").normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase().trim();
    const catIds = db.prepare(`SELECT CategoriaID AS id, CategoriaNombre AS name FROM Categorias`).all()
      .filter((r) => CATEGORIAS_SEPARADAS.some((c) => norm(c) === norm(r.name)))
      .map((r) => r.id);
    if (!catIds.length) return new Set();
    const ph = catIds.map(() => "?").join(",");
    const rows = db.prepare(`SELECT ProductID FROM Productos WHERE CategoriaID IN (${ph})`).all(...catIds);
    return new Set(rows.map((r) => Number(r.ProductID)));
  } catch (e) {
    console.warn("[db] getProductIdsCategoriasSeparadas:", e?.message || e);
    return new Set();
  }
}

export function createOrder({ empleadoId, servicioId, nota, items, asRole = null, maxTotalAllowed = null }) {
  if (!empleadoId || !Array.isArray(items) || items.length === 0) {
    throw new Error("Datos de pedido inválidos");
  }

  let getWarehouseForChildService, getWarehouseForLinkedService,
      warehouseDecrementStock, warehouseIncrementStock, getWarehouseStock;
  try {
    const wh = globalThis.__warehousesModule;
    if (wh) {
      getWarehouseForChildService  = wh.getWarehouseForChildService;
      getWarehouseForLinkedService = wh.getWarehouseForLinkedService;
      warehouseDecrementStock      = wh.warehouseDecrementStock;
      warehouseIncrementStock      = wh.warehouseIncrementStock;
      getWarehouseStock            = wh.getWarehouseStock;
    }
  } catch {}

  let chosenRole = normalizeRoleName(asRole);
  if (!chosenRole || !userHasRole(empleadoId, chosenRole)) {
    chosenRole = normalizeRoleName(getRoleNameForEmployee(empleadoId)) || "administrativo";
  }

  const servicioIdForInsert = (chosenRole === "administrativo") ? null : (servicioId || null);

  // Los pedidos de supervisor pasan primero por revisión del depósito: no se
  // toca stock al crear, se descuenta recién al confirmar (applyOrderStockDiscount).
  // Los administrativos siguen igual: descuentan y validan al crear.
  const deferStock = (chosenRole === "supervisor");

  const childWarehouse = (servicioIdForInsert && getWarehouseForChildService)
    ? getWarehouseForChildService(servicioIdForInsert)
    : null;
  const linkedWarehouse = (!childWarehouse && servicioIdForInsert && getWarehouseForLinkedService)
    ? getWarehouseForLinkedService(servicioIdForInsert)
    : null;

  // Los uniformes no consumen el presupuesto del servicio: se controla sólo la
  // parte de insumos. Así un pedido de uniformes nunca queda bloqueado, y
  // tampoco se puede esquivar el límite metiendo un uniforme en un pedido común.
  const idsSinPresupuesto = Number.isFinite(maxTotalAllowed)
    ? getProductIdsCategoriasSeparadas()
    : new Set();

  const tx = db.transaction(() => {
    let total = 0;
    let totalPresupuestable = 0;

    const sch = discoverCatalogSchema();
    if (!sch.ok) throw new Error(sch.reason);
    const { products } = sch.tables;
    const { prodId, prodName, prodPrice, prodCode, prodStock } = sch.cols;
    const hasStock = !!prodStock;

    const insPedido = db.prepare(`
      INSERT INTO Pedidos (EmpleadoID, Rol, Nota, ServicioID, Total, Status)
      VALUES (?, ?, ?, ?, 0, ?)
    `);
    const pedidoId = insPedido.run(
      empleadoId,
      String(chosenRole),
      String(nota || ""),
      servicioIdForInsert,
      deferStock ? "revision_deposito" : "open"
    ).lastInsertRowid;

    // Administrativos cuentan desde el momento de crearse (descuentan stock acá).
    // Los de supervisor recién se contabilizan al retirarse (en el depósito).
    if (!deferStock) {
      try { db.prepare(`UPDATE Pedidos SET contabilizado_at = datetime('now') WHERE PedidoID = ?`).run(pedidoId); }
      catch { /* la columna se asegura al arrancar; si no está, no rompe la creación */ }
    } else if (servicioIdForInsert && idsServiciosFueraDeDeposito(1).has(Number(servicioIdForInsert))) {
      // Río Cuarto y Maralim no pasan por el depósito central: cuentan ya, sin tocar stock.
      const { f } = db.prepare(`SELECT Fecha AS f FROM Pedidos WHERE PedidoID = ?`).get(pedidoId);
      db.prepare(CONTAR_RIO_CUARTO).run({ id: pedidoId, cuando: f || new Date().toISOString().slice(0, 19).replace("T", " ") });
    }

    const insItem = db.prepare(`
      INSERT INTO PedidoItems (PedidoID, ProductoID, Nombre, Precio, Cantidad, Subtotal, Codigo, cantidad_original)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);

    for (const it of items) {
      const pid = Number(it.productId);
      const cantidad = Math.max(1, Number(it.cantidad ?? it.qty ?? 1));

      const row = db.prepare(`
        SELECT
          ${prodName} AS name,
          ${prodPrice ? prodPrice : "NULL"} AS price,
          ${prodCode ? prodCode : "''"}  AS code
          ${hasStock ? `, COALESCE(${prodStock},0) AS stock` : ""}
        FROM ${products}
        WHERE ${prodId} = ?
        LIMIT 1
      `).get(pid);

      if (!row) throw new Error(`Producto inválido: ${pid}`);

      const precio = row.price != null ? Number(row.price) : 0;

      // Supervisor: no se descuenta stock al crear (va a revisión del depósito).
      if (!deferStock) {
      if (childWarehouse && warehouseDecrementStock && getWarehouseStock) {
        const avail = getWarehouseStock(childWarehouse.id, pid);
        if (avail < cantidad) {
          throw new Error(
            avail <= 0
              ? `Sin stock en ${childWarehouse.name}: ${row.name}`
              : `Stock insuficiente en ${childWarehouse.name}: ${row.name} (máx ${avail})`
          );
        }
        warehouseDecrementStock({
          warehouseId: childWarehouse.id,
          productId:   pid,
          qty:         cantidad,
          serviceId:   servicioIdForInsert,
          pedidoId,
          name:        row.name,
          code:        row.code || null,
          price:       precio,
        });
      }
      else if (linkedWarehouse && warehouseIncrementStock) {
        if (hasStock) {
          const available = Number(row.stock ?? 0);
          if (available >= cantidad) {
            const upd = db.prepare(`
              UPDATE ${products}
              SET ${prodStock} = ${prodStock} - ?
              WHERE ${prodId} = ? AND COALESCE(${prodStock},0) >= ?
            `).run(cantidad, pid, cantidad);
            if (upd.changes !== 1) {
              const again = db.prepare(
                `SELECT COALESCE(${prodStock},0) AS stock FROM ${products} WHERE ${prodId} = ? LIMIT 1`
              ).get(pid)?.stock ?? 0;
              throw new Error(
                again <= 0
                  ? `Sin stock: ${row.name}`
                  : `Stock insuficiente: ${row.name} (máx ${again})`
              );
            }
          } else {
            const { incoming } = getFutureIncomingForProduct(pid);
            if (!(available <= 0 && incoming >= cantidad)) {
              throw new Error(
                available <= 0
                  ? `Sin stock: ${row.name}`
                  : `Stock insuficiente: ${row.name} (máx ${available})`
              );
            }
          }
        }
        warehouseIncrementStock({
          warehouseId: linkedWarehouse.id,
          productId:   pid,
          qty:         cantidad,
          serviceId:   servicioIdForInsert,
          pedidoId,
          name:        row.name,
          code:        row.code || null,
          price:       precio,
        });
      }
      else if (hasStock) {
        const available = Number(row.stock ?? 0);

        if (available >= cantidad) {
          const upd = db.prepare(`
            UPDATE ${products}
            SET ${prodStock} = ${prodStock} - ?
            WHERE ${prodId} = ? AND COALESCE(${prodStock},0) >= ?
          `).run(cantidad, pid, cantidad);

          if (upd.changes !== 1) {
            const again = db.prepare(
              `SELECT COALESCE(${prodStock},0) AS stock FROM ${products} WHERE ${prodId} = ? LIMIT 1`
            ).get(pid)?.stock ?? 0;
            throw new Error(
              again <= 0
                ? `Sin stock: ${row.name}`
                : `Stock insuficiente: ${row.name} (máx ${again})`
            );
          }
        } else {
          const { incoming } = getFutureIncomingForProduct(pid);

          if (available <= 0 && incoming >= cantidad) {
            // permitido contra ingreso futuro
          } else {
            throw new Error(
              available <= 0
                ? `Sin stock: ${row.name}`
                : `Stock insuficiente: ${row.name} (máx ${available})`
            );
          }
        }
      }
      } // fin if (!deferStock)

      const subtotal = precio * cantidad;
      total += subtotal;
      // Los uniformes suman al total del pedido pero no al que se compara
      // contra el presupuesto del servicio.
      if (!idsSinPresupuesto.has(Number(pid))) totalPresupuestable += subtotal;
      // La octava columna es lo que pidió el supervisor: queda fija aunque
      // después el depósito ajuste la cantidad.
      insItem.run(pedidoId, pid, row.name, precio, cantidad, subtotal, row.code || "", cantidad);
    }

    if (Number.isFinite(maxTotalAllowed) && totalPresupuestable > maxTotalAllowed) {
      const err = new Error("ORDER_OVER_LIMIT");
      err.code = "ORDER_OVER_LIMIT";
      throw err;
    }
    db.prepare(`UPDATE Pedidos SET Total = ? WHERE PedidoID = ?`).run(total, pedidoId);
    return pedidoId;
  });

  return tx();
}

/**
 * Descuenta el stock de un pedido que estaba en revisión del depósito, usando
 * sus PedidoItems FINALES. Primero valida todo contra el stock actual real (no
 * ingresos futuros): si algún insumo no alcanza, no descuenta nada y devuelve
 * { ok:false, faltantes:[...] }. Si todo entra, descuenta y devuelve { ok:true }.
 * Nunca deja stock negativo.
 */
export function applyOrderStockDiscount(pedidoId) {
  let getWarehouseForChildService, getWarehouseForLinkedService,
      warehouseDecrementStock, warehouseIncrementStock, getWarehouseStock;
  try {
    const wh = globalThis.__warehousesModule;
    if (wh) {
      getWarehouseForChildService  = wh.getWarehouseForChildService;
      getWarehouseForLinkedService = wh.getWarehouseForLinkedService;
      warehouseDecrementStock      = wh.warehouseDecrementStock;
      warehouseIncrementStock      = wh.warehouseIncrementStock;
      getWarehouseStock            = wh.getWarehouseStock;
    }
  } catch {}

  const ped = db.prepare(`SELECT PedidoID, ServicioID, Rol FROM Pedidos WHERE PedidoID = ?`).get(pedidoId);
  if (!ped) return { ok: false, error: "Pedido no encontrado" };

  const servicioId = ped.ServicioID || null;
  const childWarehouse = (servicioId && getWarehouseForChildService)
    ? getWarehouseForChildService(servicioId) : null;
  const linkedWarehouse = (!childWarehouse && servicioId && getWarehouseForLinkedService)
    ? getWarehouseForLinkedService(servicioId) : null;

  const sch = discoverCatalogSchema();
  if (!sch.ok) return { ok: false, error: sch.reason };
  const { products } = sch.tables;
  const { prodId, prodName, prodStock } = sch.cols;
  const hasStock = !!prodStock;

  // Sólo se descuenta lo que realmente sale: lo que quedó pendiente sigue en
  // el depósito y se descontará cuando se entregue.
  const items = db.prepare(
    `SELECT ProductoID AS pid, Nombre AS name,
            Cantidad - COALESCE(cantidad_pendiente,0) AS cantidad
     FROM PedidoItems WHERE PedidoID = ?`
  ).all(pedidoId).filter((i) => Number(i.cantidad) > 0);
  if (!items.length) return { ok: false, error: "El pedido no tiene ítems" };

  // Stock disponible de cada insumo, según la rama que corresponda.
  const disponibleDe = (pid) => {
    if (childWarehouse && getWarehouseStock) return Number(getWarehouseStock(childWarehouse.id, pid) ?? 0);
    if (hasStock) {
      const r = db.prepare(`SELECT COALESCE(${prodStock},0) AS stock FROM ${products} WHERE ${prodId} = ? LIMIT 1`).get(pid);
      return Number(r?.stock ?? 0);
    }
    return Infinity; // sin control de stock configurado
  };

  // Fase 1: validar TODO. Si algo no alcanza, no se toca nada.
  const faltantes = [];
  for (const it of items) {
    const cantidad = Math.max(1, Number(it.cantidad || 0));
    const disp = disponibleDe(it.pid);
    if (disp < cantidad) {
      faltantes.push({ productId: it.pid, nombre: it.name, disponible: disp === Infinity ? null : disp, pedido: cantidad });
    }
  }
  if (faltantes.length) return { ok: false, faltantes };

  // Fase 2: descontar en una transacción.
  const tx = db.transaction(() => {
    for (const it of items) {
      const pid = it.pid;
      const cantidad = Math.max(1, Number(it.cantidad || 0));
      const precio = 0; // el precio ya está guardado en el item; acá sólo movemos stock
      if (childWarehouse && warehouseDecrementStock) {
        warehouseDecrementStock({ warehouseId: childWarehouse.id, productId: pid, qty: cantidad, serviceId: servicioId, pedidoId, name: it.name, code: null, price: precio });
      } else if (linkedWarehouse && warehouseIncrementStock) {
        if (hasStock) db.prepare(`UPDATE ${products} SET ${prodStock} = ${prodStock} - ? WHERE ${prodId} = ?`).run(cantidad, pid);
        warehouseIncrementStock({ warehouseId: linkedWarehouse.id, productId: pid, qty: cantidad, serviceId: servicioId, pedidoId, name: it.name, code: null, price: precio });
      } else if (hasStock) {
        db.prepare(`UPDATE ${products} SET ${prodStock} = ${prodStock} - ? WHERE ${prodId} = ?`).run(cantidad, pid);
      }
    }
  });
  tx();
  return { ok: true };
}

/**
 * Ajusta el stock por la DIFERENCIA cuando se edita un pedido cuyo stock YA se
 * había descontado (los administrativos descuentan al crearse). Recibe deltas
 * en unidades: positivo = hay que sacar más stock, negativo = hay que devolver.
 *
 * Valida primero todos los aumentos contra el stock actual: si alguno no
 * alcanza, no toca nada y devuelve { ok:false, faltantes }. Nunca deja negativo.
 */
export function applyOrderStockDelta(pedidoId, deltas, { permitirNegativo = false } = {}) {
  let getWarehouseForChildService, getWarehouseForLinkedService,
      warehouseDecrementStock, warehouseIncrementStock, getWarehouseStock;
  try {
    const wh = globalThis.__warehousesModule;
    if (wh) {
      getWarehouseForChildService  = wh.getWarehouseForChildService;
      getWarehouseForLinkedService = wh.getWarehouseForLinkedService;
      warehouseDecrementStock      = wh.warehouseDecrementStock;
      warehouseIncrementStock      = wh.warehouseIncrementStock;
      getWarehouseStock            = wh.getWarehouseStock;
    }
  } catch { /* sin depósitos configurados */ }

  const cambios = (deltas || []).filter((d) => Number(d.delta) !== 0);
  if (!cambios.length) return { ok: true, sinCambios: true };

  const ped = db.prepare(`SELECT PedidoID, ServicioID FROM Pedidos WHERE PedidoID = ?`).get(pedidoId);
  if (!ped) return { ok: false, error: "Pedido no encontrado" };

  const servicioId = ped.ServicioID || null;
  const childWarehouse = (servicioId && getWarehouseForChildService)
    ? getWarehouseForChildService(servicioId) : null;
  const linkedWarehouse = (!childWarehouse && servicioId && getWarehouseForLinkedService)
    ? getWarehouseForLinkedService(servicioId) : null;

  const sch = discoverCatalogSchema();
  if (!sch.ok) return { ok: false, error: sch.reason };
  const { products } = sch.tables;
  const { prodId, prodStock } = sch.cols;
  const hasStock = !!prodStock;

  const disponibleDe = (pid) => {
    if (childWarehouse && getWarehouseStock) return Number(getWarehouseStock(childWarehouse.id, pid) ?? 0);
    if (hasStock) {
      const r = db.prepare(`SELECT COALESCE(${prodStock},0) AS stock FROM ${products} WHERE ${prodId} = ? LIMIT 1`).get(pid);
      return Number(r?.stock ?? 0);
    }
    return Infinity;
  };

  // Fase 1: validar sólo los aumentos. Las devoluciones nunca fallan.
  // Si el pedido YA se despachó, el material salió físicamente: la corrección se
  // aplica igual (permitirNegativo) y sólo se informa qué quedó en descubierto.
  const faltantes = [];
  for (const c of cambios) {
    const delta = Number(c.delta);
    if (delta <= 0) continue;
    const disp = disponibleDe(c.productId);
    if (disp < delta) {
      faltantes.push({ productId: c.productId, nombre: c.nombre || `Producto ${c.productId}`,
        disponible: disp === Infinity ? null : disp, pedido: delta });
    }
  }
  if (faltantes.length && !permitirNegativo) return { ok: false, faltantes };

  // Fase 2: aplicar todo junto.
  // Con permitirNegativo (corrección de un pedido ya despachado) el stock no
  // puede quedar negativo: la base lo prohíbe. Se descuenta lo que hay, la
  // corrección del pedido se guarda igual y el faltante se informa aparte.
  const tope = new Map();
  if (permitirNegativo) {
    for (const f of faltantes) tope.set(f.productId, Number(f.disponible ?? 0));
  }

  const tx = db.transaction(() => {
    for (const c of cambios) {
      let delta = Number(c.delta);
      const pid = c.productId;
      if (delta > 0 && tope.has(pid)) delta = Math.max(0, tope.get(pid));
      if (delta === 0) continue;
      const abs = Math.abs(delta);
      if (childWarehouse && warehouseDecrementStock && warehouseIncrementStock) {
        const mover = delta > 0 ? warehouseDecrementStock : warehouseIncrementStock;
        mover({ warehouseId: childWarehouse.id, productId: pid, qty: abs, serviceId: servicioId,
                pedidoId, name: c.nombre || null, code: null, price: 0 });
      } else if (linkedWarehouse && warehouseIncrementStock && warehouseDecrementStock) {
        if (hasStock) {
          db.prepare(`UPDATE ${products} SET ${prodStock} = ${prodStock} - ? WHERE ${prodId} = ?`).run(delta, pid);
        }
        const mover = delta > 0 ? warehouseIncrementStock : warehouseDecrementStock;
        mover({ warehouseId: linkedWarehouse.id, productId: pid, qty: abs, serviceId: servicioId,
                pedidoId, name: c.nombre || null, code: null, price: 0 });
      } else if (hasStock) {
        // delta positivo resta stock; negativo lo devuelve
        db.prepare(`UPDATE ${products} SET ${prodStock} = ${prodStock} - ? WHERE ${prodId} = ?`).run(delta, pid);
      }
    }
  });
  tx();
  // `descubierto` avisa qué insumos quedaron sin respaldo de stock al corregir
  // un pedido ya despachado (se aplicó igual porque el material ya había salido).
  return { ok: true, descubierto: faltantes.length ? faltantes : null };
}

export function getFullOrder(pedidoId) {
  const ped = db.prepare(`
    SELECT p.PedidoID AS id, p.EmpleadoID, p.Rol, p.Nota, p.Total, p.Fecha, p.ServicioID
    FROM Pedidos p WHERE p.PedidoID = ?
  `).get(pedidoId);
  if (!ped) return null;
  // `qty` es lo que se entrega en esta tanda; `pendiente` lo que queda para la
  // próxima. El remito muestra las dos cosas y conserva el mismo número.
  const items = db.prepare(`
    SELECT PedidoItemID AS id, ProductoID AS productId, Nombre AS name,
           Precio AS price,
           Cantidad - COALESCE(cantidad_pendiente,0) AS qty,
           Cantidad AS qtyPedida,
           COALESCE(cantidad_pendiente,0) AS pendiente,
           (Cantidad - COALESCE(cantidad_pendiente,0)) * Precio AS subtotal,
           Codigo AS code
    FROM PedidoItems WHERE PedidoID = ? ORDER BY PedidoItemID
  `).all(pedidoId);

  const user = getUserById(ped.EmpleadoID);
  const servicio = ped.ServicioID ? getServiceById(ped.ServicioID) : null;

  // Cuántas entregas lleva el pedido (para el "entrega N de ..." del remito).
  let entregas = 1;
  try {
    entregas = db.prepare(
      `SELECT COALESCE(MAX(numero),1) AS n FROM pedido_despacho_items WHERE pedido_id = ?`
    ).get(pedidoId)?.n || 1;
  } catch { /* la tabla puede no existir todavía */ }

  const pendienteTotal = items.reduce((s, i) => s + Number(i.pendiente || 0), 0);
  return { ...ped, items, user, servicio, entregas, pendienteTotal };
}

export function getServiceEmails(serviceId) {
  if (!serviceId) return [];
  try {
    const rows = db.prepare(`SELECT email FROM service_emails WHERE CAST(service_id AS TEXT) = CAST(? AS TEXT)`).all(serviceId);
    return rows.map(r => r.email).filter(Boolean);
  } catch { return []; }
}
export function logEmail({ entityType, entityId, to, subject, status, providerId, error }) {
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS email_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        entity_type TEXT,
        entity_id   TEXT,
        to_email    TEXT,
        subject     TEXT,
        status      TEXT,
        provider_id TEXT,
        error       TEXT,
        created_at  TEXT DEFAULT (datetime('now'))
      );
    `);
    db.prepare(`
      INSERT INTO email_log (entity_type, entity_id, to_email, subject, status, provider_id, error, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))
    `).run(entityType, entityId, String(to || ""), String(subject || ""), String(status || ""), providerId || null, error || null);
  } catch (e) {
    console.warn("[email_log] no se pudo insertar:", e?.message || e);
  }
}

export function ensureSupervisorPivot() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS supervisor_services (
      EmpleadoID  INTEGER NOT NULL,
      ServicioID  INTEGER NOT NULL,
      PRIMARY KEY (EmpleadoID, ServicioID)
    );
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_supserv_emp ON supervisor_services(EmpleadoID);`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_supserv_srv ON supervisor_services(ServicioID);`);
}
export function ensureSupervisorPivotExclusive() {
  ensureSupervisorPivot();

  const tx = db.transaction(() => {
    const dups = db.prepare(`
      SELECT ServicioID, COUNT(*) AS c
      FROM supervisor_services
      GROUP BY ServicioID
      HAVING c > 1
    `).all();

    const selRows = db.prepare(`
      SELECT rowid AS rid
      FROM supervisor_services
      WHERE CAST(ServicioID AS TEXT) = CAST(? AS TEXT)
      ORDER BY rid DESC
    `);
    const delOld = db.prepare(`DELETE FROM supervisor_services WHERE rowid = ?`);

    for (const d of dups) {
      const rows = selRows.all(d.ServicioID);
      for (let i = 1; i < rows.length; i++) delOld.run(rows[i].rid);
    }

    db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS ux_supervisor_services_service
      ON supervisor_services (ServicioID);
      CREATE UNIQUE INDEX IF NOT EXISTS ux_supervisor_services_pair
      ON supervisor_services (EmpleadoID, ServicioID);
    `);
  });

  tx();
}
ensureSupervisorPivotExclusive();

// Al eliminar un servicio quedaba viva su fila en supervisor_services, así que
// el supervisor lo seguía viendo como si existiera. Se borran las asignaciones
// de servicios ya eliminados. La comparación es numérica porque algunos
// ServiciosID quedaron guardados como REAL (904.0) y CAST(... AS TEXT) daba
// "904.0", que no matchea con "904".
export function limpiarAsignacionesDeServiciosBorrados() {
  try {
    const srvInfo = tinfo("Servicios");
    if (!srvInfo.some((c) => c.name === "deleted_at")) return 0;
    const idCol = srvInfo.find((c) => c.pk === 1)?.name || "ServiciosID";
    const r = db.prepare(`
      DELETE FROM supervisor_services
      WHERE EXISTS (
        SELECT 1 FROM Servicios s
        WHERE CAST(s.${idCol} AS INTEGER) = CAST(supervisor_services.ServicioID AS INTEGER)
          AND s.deleted_at IS NOT NULL
      )
    `).run();
    if (r.changes) console.log(`[supervisor_services] ${r.changes} asignación(es) de servicios eliminados dadas de baja`);
    return r.changes || 0;
  } catch (e) {
    console.warn("[supervisor_services] no se pudo limpiar asignaciones borradas:", e?.message || e);
    return 0;
  }
}
limpiarAsignacionesDeServiciosBorrados();

/** Quita al servicio del supervisor que lo tuviera asignado. */
export function desasignarServicio(ServicioID) {
  ensureSupervisorPivot();
  const num = Number(ServicioID);
  const r = Number.isFinite(num)
    ? db.prepare(`DELETE FROM supervisor_services WHERE CAST(ServicioID AS INTEGER) = ?`).run(Math.trunc(num))
    : db.prepare(`DELETE FROM supervisor_services WHERE CAST(ServicioID AS TEXT) = CAST(? AS TEXT)`).run(String(ServicioID));
  return r.changes || 0;
}

export function listSupervisorAssignments() {
  ensureSupervisorPivot();
  return db.prepare(`
    SELECT rowid AS id, EmpleadoID, ServicioID
    FROM supervisor_services
    ORDER BY ServicioID
  `).all();
}
export function assignServiceToSupervisorExclusive(EmpleadoID, ServicioID) {
  ensureSupervisorPivotExclusive();

  const existing = db.prepare(`
    SELECT EmpleadoID FROM supervisor_services
    WHERE CAST(ServicioID AS TEXT) = CAST(? AS TEXT)
    LIMIT 1
  `).get(ServicioID);

  if (existing && Number(existing.EmpleadoID) !== Number(EmpleadoID)) {
    const err = new Error(`El servicio ${ServicioID} ya está asignado al supervisor ${existing.EmpleadoID}`);
    err.status = 409;
    err.code = "SERVICE_TAKEN";
    throw err;
  }

  db.prepare(`
    INSERT OR IGNORE INTO supervisor_services (EmpleadoID, ServicioID)
    VALUES (?, ?)
  `).run(EmpleadoID, ServicioID);

  return true;
}
export function reassignServiceToSupervisor(EmpleadoID, ServicioID) {
  ensureSupervisorPivotExclusive();
  const tx = db.transaction(() => {
    db.prepare(`DELETE FROM supervisor_services WHERE CAST(ServicioID AS TEXT) = CAST(? AS TEXT)`).run(ServicioID);
    db.prepare(`INSERT INTO supervisor_services (EmpleadoID, ServicioID) VALUES (?, ?)`).run(EmpleadoID, ServicioID);
  });
  tx();
  return true;
}
export function unassignService({ id, EmpleadoID, ServicioID }) {
  ensureSupervisorPivotExclusive();
  if (id != null) {
    const r = db.prepare(`DELETE FROM supervisor_services WHERE rowid = ?`).run(Number(id));
    return r.changes > 0;
  }
  if (EmpleadoID != null && ServicioID != null) {
    const r = db.prepare(`DELETE FROM supervisor_services WHERE EmpleadoID = ? AND ServicioID = ?`)
      .run(Number(EmpleadoID), Number(ServicioID));
    return r.changes > 0;
  }
  return false;
}
// Empresas donde el supervisor ve TODOS los servicios, sin asignación previa.
// En Pazar los supervisores rotan entre servicios, así que atarlos a uno fijo
// no sirve. No se resuelve cargando todo en supervisor_services porque esa
// tabla tiene un índice único por ServicioID (ux_supervisor_services_service):
// cada servicio admite un solo supervisor, y ensureSupervisorPivotExclusive()
// borra los duplicados en cada arranque. Además, así los servicios nuevos
// quedan disponibles solos, sin tener que asignarlos uno por uno.
const EMPRESAS_TODOS_LOS_SERVICIOS = new Set([2]); // 2 = Pazar

/** true si en esa empresa los supervisores ven todos los servicios. */
export function empresaVeTodosLosServicios(empresaId) {
  return empresaId != null && EMPRESAS_TODOS_LOS_SERVICIOS.has(Number(empresaId));
}

function empresaDeEmpleado(userId) {
  try {
    const row = db.prepare(
      `SELECT empresa_id FROM Empleados WHERE CAST(EmpleadosID AS TEXT) = CAST(? AS TEXT) LIMIT 1`
    ).get(userId);
    return row?.empresa_id ?? null;
  } catch {
    return null;
  }
}

export function listServicesByUser(userId, empresaId = null) {
  ensureSupervisorPivotExclusive();
  const spec = resolveServicesTable();
  const srvInfo = tinfo("Servicios");
  const hasEmpresa = srvInfo.some(c => c.name === "empresa_id");
  const hasDeleted = srvInfo.some(c => c.name === "deleted_at");

  // La mayoría de las llamadas no pasan empresaId, así que se deduce del empleado.
  const empresa = empresaId != null ? Number(empresaId) : empresaDeEmpleado(userId);

  if (hasEmpresa && empresa != null && EMPRESAS_TODOS_LOS_SERVICIOS.has(Number(empresa))) {
    const rows = db.prepare(`
      SELECT s.${spec.idCol} AS sid,
             ${spec.nameExpr} AS sname
      FROM ${spec.table} s
      WHERE s.empresa_id = ?
      ${hasDeleted ? "AND s.deleted_at IS NULL" : ""}
      ORDER BY sname COLLATE NOCASE
    `).all(Number(empresa));
    return rows.map(r => ({ id: Number(r.sid), name: String(r.sname) }));
  }

  const empresaFilter = (hasEmpresa && empresa != null)
    ? `AND s.empresa_id = ${Number(empresa)}`
    : "";
  const rows = db.prepare(`
    SELECT s.${spec.idCol} AS sid,
           ${spec.nameExpr} AS sname
    FROM supervisor_services a
    JOIN ${spec.table} s
      ON CAST(s.${spec.idCol} AS TEXT) = CAST(a.ServicioID AS TEXT)
    WHERE CAST(a.EmpleadoID AS TEXT) = CAST(? AS TEXT)
    ${hasDeleted ? "AND s.deleted_at IS NULL" : ""}
    ${empresaFilter}
    ORDER BY sname COLLATE NOCASE
  `).all(String(userId));   // si va como número, se ata como REAL y CAST(? AS TEXT) da "31.0": no matchea
  return rows.map(r => ({ id: Number(r.sid), name: String(r.sname) }));
}
export function getAssignedServices(userId) { return listServicesByUser(userId); }
export function getServiceNameById(servicioId) {
  if (servicioId == null || String(servicioId).trim() === "") return null;
  try {
    // Comparación como entero: algunos ServiciosID (p. ej. servicios de Pazar)
    // quedaron guardados como REAL (904.0), y CAST(... AS TEXT) daba "904.0" que
    // no matcheaba con "904". Normalizar a entero resuelve todos los casos.
    const row = db.prepare(`
      SELECT ServicioNombre AS name
      FROM Servicios
      WHERE CAST(ServiciosID AS INTEGER) = CAST(? AS INTEGER)
      LIMIT 1
    `).get(servicioId);
    return row?.name ? String(row.name).trim() : null;
  } catch (e) {
    console.error("[db] getServiceNameById error:", e?.message || e);
    return null;
  }
}
export function ensureServiceProductsPivot() {
  try {
    const exists = db.prepare(`
      SELECT name FROM sqlite_master WHERE type='table' AND name='service_products' LIMIT 1
    `).get();

    if (!exists) {
      db.exec(`
        CREATE TABLE service_products (
          ServicioID  TEXT NOT NULL,
          ProductoID  TEXT NOT NULL,
          PRIMARY KEY (ServicioID, ProductoID)
        );
      `);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_sp_serv ON service_products(ServicioID);`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_sp_prod ON service_products(ProductoID);`);
      return;
    }

    const det = detectSPCols();
    if (det) {
      db.exec(`CREATE INDEX IF NOT EXISTS idx_sp_serv ON service_products(${det.srv});`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_sp_prod ON service_products(${det.prod});`);
    } else {
      console.warn("[db] service_products existe pero no se reconocen sus columnas; omitiendo creación de índices.");
    }
  } catch (e) {
    console.error("[db] ensureServiceProductsPivot error:", e?.message || e);
  }
}

export function listProductIdsForService(servicioId) {
  ensureServiceProductsPivot();
  const rows = db.prepare(`
    SELECT ProductoID AS id
    FROM service_products
    WHERE CAST(ServicioID AS TEXT) = CAST(? AS TEXT)
    ORDER BY CAST(ProductoID AS TEXT)
  `).all(String(servicioId));
  return rows.map(r => String(r.id));
}

export function replaceServiceProducts(servicioId, productIds = []) {
  ensureServiceProductsPivot();
  const tx = db.transaction(() => {
    db.prepare(`DELETE FROM service_products WHERE CAST(ServicioID AS TEXT) = CAST(? AS TEXT)`)
      .run(String(servicioId));
    const ins = db.prepare(`INSERT OR IGNORE INTO service_products (ServicioID, ProductoID) VALUES (?, ?)`);

    for (const pid of productIds) {
      if (pid == null || pid === "") continue;
      ins.run(String(servicioId), String(pid));
    }
  });
  tx();
  return listProductIdsForService(servicioId);
}
function detectSPCols() {
  const t = db.prepare(`
    SELECT name FROM sqlite_master WHERE type='table' AND name='service_products' LIMIT 1
  `).get();
  if (!t) return null;

  const cols = db.prepare(`PRAGMA table_info('service_products')`).all()
                 .map(c => String(c.name).toLowerCase());

  if (cols.includes("servicioid") && cols.includes("productoid")) {
    return { srv: "ServicioID",  prod: "ProductoID" };
  }
  if (cols.includes("servicio_id") && cols.includes("producto_id")) {
    return { srv: "servicio_id", prod: "producto_id" };
  }
  if (cols.includes("service_id") && cols.includes("product_id")) {
    return { srv: "service_id",  prod: "product_id" };
  }
  return null;
}

/* ======================================================
   Grupos de insumos (sólo Kazaro)

   Hasta acá los insumos de cada servicio se guardaban uno por uno en
   service_products: 100.000 filas para una regla que en realidad son dos
   preguntas por servicio ("¿lleva limpieza?", "¿lleva descartables?").

   Ahora la regla es la verdad y service_products es el resultado que se
   recalcula a partir de ella. Así el circuito de pedidos no cambia en nada
   y un insumo nuevo de limpieza entra solo en todos los servicios que la
   llevan, sin tocar servicio por servicio.
   ====================================================== */

/* Clasificación del servicio: el "grupo" son los rubros con los que el área
   ya venía trabajando (Públicos, Privados, Supermercados, EPEC, Clubes…) y la
   zona es la operativa (CBA, RIO IV, UNION…). Antes vivían sólo en una planilla
   aparte, así que la app no podía ni agrupar ni filtrar por ellos. */
export function ensureServiciosFicha() {
  try {
    const cols = tinfo("Servicios").map((c) => c.name);
    if (!cols.includes("grupo")) db.exec(`ALTER TABLE Servicios ADD COLUMN grupo TEXT`);
    if (!cols.includes("zona")) db.exec(`ALTER TABLE Servicios ADD COLUMN zona TEXT`);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_servicios_grupo ON Servicios(grupo);`);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_servicios_zona ON Servicios(zona);`);

    // Los grupos y las zonas se crean y se administran; no son texto libre que
    // cada uno escribe como quiere. El catálogo es la lista que se ofrece.
    db.exec(`
      CREATE TABLE IF NOT EXISTS clasificacion_catalogo (
        tipo       TEXT NOT NULL,
        nombre     TEXT NOT NULL,
        empresa_id INTEGER NOT NULL,
        PRIMARY KEY (tipo, nombre, empresa_id)
      );
    `);

    // Lo que ya estaba cargado en los servicios entra al catálogo, para no
    // perder lo importado antes de que existiera esta tabla.
    db.exec(`
      INSERT OR IGNORE INTO clasificacion_catalogo (tipo, nombre, empresa_id)
      SELECT 'grupo', grupo, empresa_id FROM Servicios
      WHERE grupo IS NOT NULL AND TRIM(grupo) <> '' AND empresa_id IS NOT NULL;
      INSERT OR IGNORE INTO clasificacion_catalogo (tipo, nombre, empresa_id)
      SELECT 'zona', zona, empresa_id FROM Servicios
      WHERE zona IS NOT NULL AND TRIM(zona) <> '' AND empresa_id IS NOT NULL;
    `);
  } catch (e) {
    console.error("[db] ensureServiciosFicha error:", e?.message || e);
  }
}
ensureServiciosFicha();

// La regla es sólo de Kazaro; en Pazar los servicios siguen como estaban.
export const EMPRESA_CON_GRUPOS = 1;

/* Rubros de insumos.

   Antes había dos grupos fijos en el código (limpieza / descartables) con un
   tilde cada uno, así que un insumo podía estar en los dos o en ninguno, y
   "ninguno" no distinguía "todavía no lo miré" de "no va". Ahora:
     - los rubros son una lista que administra el usuario, cada uno con su
       criterio escrito;
     - cada insumo va en UN rubro o queda "sin clasificar" (visible y contable);
     - los rubros con por_servicio = 0 (Uniformes y EPP) ordenan pero no entran
       en la regla: esos insumos se siguen asignando como hoy.

   Las tablas viejas (insumo_grupos, Servicios.lleva_*) no se borran: quedan
   como respaldo de lo que había antes de migrar. */
const RUBROS_INICIALES = [
  ["Limpieza", 1, "Lo que usa el operario para limpiar: químicos (detergente, cloro, desengrasante, ceras, perfumina) y elementos (escobas, secadores, mopas, baldes, paños, esponjas)."],
  ["Descartables", 1, "Lo que se repone para quien usa el lugar y se gasta con el uso: papeles, jabón de manos, alcohol en gel o 70%, repuestos aromatizadores, insecticidas, filtros urinales, bolsas de residuo."],
  ["Dispenser", 1, "Equipamiento que queda instalado en el lugar: dispensers, cestos y contenedores de residuos."],
  ["Extras", 1, "Lo que sólo usan algunos servicios: discos de máquina, pileta, control de plagas, espacios verdes, mantenimiento."],
  ["Uniformes y EPP", 0, "Ropa, calzado y elementos de protección personal. No depende de lo que lleva el servicio: se siguen asignando como hasta ahora."],
];

export function ensureRubrosInsumos() {
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS insumo_grupos (
        product_id TEXT NOT NULL,
        grupo      TEXT NOT NULL,
        PRIMARY KEY (product_id, grupo)
      );
      CREATE TABLE IF NOT EXISTS servicio_excepciones (
        service_id TEXT NOT NULL,
        product_id TEXT NOT NULL,
        tipo       TEXT NOT NULL,
        PRIMARY KEY (service_id, product_id)
      );
      CREATE TABLE IF NOT EXISTS insumo_rubros (
        id           INTEGER PRIMARY KEY AUTOINCREMENT,
        empresa_id   INTEGER NOT NULL,
        nombre       TEXT NOT NULL,
        criterio     TEXT,
        por_servicio INTEGER NOT NULL DEFAULT 1,
        orden        INTEGER NOT NULL DEFAULT 0
      );
      CREATE UNIQUE INDEX IF NOT EXISTS ux_insumo_rubros_nombre ON insumo_rubros(empresa_id, nombre COLLATE NOCASE);
      CREATE TABLE IF NOT EXISTS producto_rubro (
        product_id TEXT PRIMARY KEY,
        rubro_id   INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_producto_rubro_rubro ON producto_rubro(rubro_id);
      CREATE TABLE IF NOT EXISTS servicio_rubros (
        service_id TEXT NOT NULL,
        rubro_id   INTEGER NOT NULL,
        PRIMARY KEY (service_id, rubro_id)
      );
    `);

    const cols = tinfo("Servicios").map((c) => c.name);
    if (!cols.includes("lleva_limpieza")) db.exec(`ALTER TABLE Servicios ADD COLUMN lleva_limpieza INTEGER`);
    if (!cols.includes("lleva_descartables")) db.exec(`ALTER TABLE Servicios ADD COLUMN lleva_descartables INTEGER`);
    // NULL = todavía no se definió qué lleva: ese servicio no se toca nunca al
    // recalcular, para no dejar a nadie sin poder pedir. 1 = definido (aunque
    // sea "ninguno").
    if (!cols.includes("rubros_definidos")) db.exec(`ALTER TABLE Servicios ADD COLUMN rubros_definidos INTEGER`);

    // Un insumo borrado del catálogo dejaba su rubro colgado y rompía la
    // regla entera: se limpia al arrancar.
    db.exec(`
      DELETE FROM producto_rubro
      WHERE NOT EXISTS (SELECT 1 FROM Productos p WHERE CAST(p.ProductID AS TEXT) = CAST(producto_rubro.product_id AS TEXT));
    `);

    // Primera vez: rubros iniciales y migración de los dos grupos viejos.
    const hay = db.prepare(`SELECT COUNT(*) AS n FROM insumo_rubros WHERE empresa_id = ?`).get(EMPRESA_CON_GRUPOS).n;
    if (!hay) {
      db.transaction(() => {
        const ins = db.prepare(`INSERT INTO insumo_rubros (empresa_id, nombre, criterio, por_servicio, orden) VALUES (?, ?, ?, ?, ?)`);
        const ids = {};
        RUBROS_INICIALES.forEach(([nombre, porServicio, criterio], i) => {
          ids[nombre] = ins.run(EMPRESA_CON_GRUPOS, nombre, criterio, porServicio, i + 1).lastInsertRowid;
        });
        const viejoANuevo = { limpieza: ids.Limpieza, descartables: ids.Descartables };

        // Un insumo que estaba en los dos grupos (hoy no hay ninguno) queda en
        // Limpieza: es el que ya tenía más servicios.
        const insProd = db.prepare(`INSERT OR IGNORE INTO producto_rubro (product_id, rubro_id) VALUES (?, ?)`);
        for (const g of ["limpieza", "descartables"]) {
          for (const r of db.prepare(`SELECT product_id FROM insumo_grupos WHERE grupo = ?`).all(g)) {
            insProd.run(String(r.product_id), viejoANuevo[g]);
          }
        }

        const insSrv = db.prepare(`INSERT OR IGNORE INTO servicio_rubros (service_id, rubro_id) VALUES (?, ?)`);
        const marcados = db.prepare(`
          SELECT ServiciosID AS id, lleva_limpieza AS l, lleva_descartables AS d FROM Servicios
          WHERE empresa_id = ? AND (lleva_limpieza IS NOT NULL OR lleva_descartables IS NOT NULL)
        `).all(EMPRESA_CON_GRUPOS);
        const definir = db.prepare(`UPDATE Servicios SET rubros_definidos = 1 WHERE ServiciosID = ?`);
        for (const s of marcados) {
          const sid = String(Math.trunc(Number(s.id)));
          if (s.l) insSrv.run(sid, ids.Limpieza);
          if (s.d) insSrv.run(sid, ids.Descartables);
          definir.run(s.id);
        }
      })();
    }
  } catch (e) {
    console.error("[db] ensureRubrosInsumos error:", e?.message || e);
  }
}
ensureRubrosInsumos();

// El id del servicio siempre como entero en texto: en Pazar hay ServiciosID
// guardados como REAL (904.0) y CAST AS TEXT daría "904.0".
const sidTexto = (id) => String(Math.trunc(Number(id)));

export function listarRubros(empresaId = EMPRESA_CON_GRUPOS) {
  ensureRubrosInsumos();
  return db.prepare(`
    SELECT r.id, r.nombre, r.criterio, r.por_servicio AS porServicio, r.orden,
           (SELECT COUNT(*) FROM producto_rubro pr WHERE pr.rubro_id = r.id) AS productos,
           (SELECT COUNT(*) FROM servicio_rubros sr
              JOIN Servicios s ON CAST(s.ServiciosID AS INTEGER) = CAST(sr.service_id AS INTEGER)
             WHERE sr.rubro_id = r.id AND s.deleted_at IS NULL) AS servicios
    FROM insumo_rubros r WHERE r.empresa_id = ?
    ORDER BY r.orden, r.nombre COLLATE NOCASE
  `).all(empresaId);
}

export function rubroDeLaEmpresa(rubroId, empresaId = EMPRESA_CON_GRUPOS) {
  return db.prepare(`SELECT * FROM insumo_rubros WHERE id = ? AND empresa_id = ?`).get(Number(rubroId), empresaId) || null;
}

/** product_id -> rubro_id, sólo de lo confirmado. */
export function leerRubrosDeProductos() {
  ensureRubrosInsumos();
  return new Map(db.prepare(`SELECT product_id, rubro_id FROM producto_rubro`).all().map((r) => [String(r.product_id), Number(r.rubro_id)]));
}

/** Cambia el rubro de varios insumos. rubroId null = sin clasificar. */
export function asignarRubroAProductos(asignaciones) {
  ensureRubrosInsumos();
  const up = db.prepare(`INSERT INTO producto_rubro (product_id, rubro_id) VALUES (?, ?)
    ON CONFLICT(product_id) DO UPDATE SET rubro_id = excluded.rubro_id`);
  const del = db.prepare(`DELETE FROM producto_rubro WHERE product_id = ?`);
  let cambios = 0;
  db.transaction(() => {
    for (const a of asignaciones) {
      const pid = String(a.productId);
      cambios += a.rubroId == null ? del.run(pid).changes : up.run(pid, Number(a.rubroId)).changes;
    }
  })();
  return cambios;
}

/**
 * Qué hace la regla con un servicio:
 *   deseados    → lo que le corresponde (rubros del servicio + excepciones)
 *   gestionados → los insumos que la regla administra (confirmados en un rubro
 *                 por servicio). Lo que NO está acá (uniformes, EPP, sin
 *                 clasificar) no se agrega ni se quita: queda como está.
 */
function reglaDelServicio(servicioId, ctx) {
  const sid = sidTexto(servicioId);
  const suyos = new Set(
    db.prepare(`SELECT rubro_id FROM servicio_rubros WHERE service_id = ?`).all(sid).map((r) => Number(r.rubro_id))
  );
  const deseados = new Set();
  for (const [pid, rid] of ctx.productos) {
    if (ctx.porServicio.has(rid) && suyos.has(rid)) deseados.add(pid);
  }
  const quita = new Set();
  for (const e of db.prepare(`SELECT product_id, tipo FROM servicio_excepciones WHERE service_id = ?`).all(sid)) {
    const pid = String(e.product_id);
    // Una excepción "suma" de un insumo borrado también rompía la escritura.
    if (e.tipo === "suma") { if (ctx.existe(pid)) deseados.add(pid); }
    else { deseados.delete(pid); quita.add(pid); }
  }
  return { deseados, quita };
}

function contextoRegla() {
  const porServicio = new Set(
    db.prepare(`SELECT id FROM insumo_rubros WHERE empresa_id = ? AND por_servicio = 1`).all(EMPRESA_CON_GRUPOS).map((r) => Number(r.id))
  );
  // Sólo insumos que siguen existiendo: si uno se borró del catálogo y quedó
  // clasificado, asignarlo hace fallar la escritura entera (service_products
  // tiene clave foránea contra Productos) y no se podía guardar ninguna regla.
  const productos = new Map(
    db.prepare(`
      SELECT pr.product_id AS pid, pr.rubro_id AS rid
      FROM producto_rubro pr
      JOIN Productos p ON CAST(p.ProductID AS TEXT) = CAST(pr.product_id AS TEXT)
      WHERE p.empresa_id = ?
    `).all(EMPRESA_CON_GRUPOS).map((r) => [String(r.pid), Number(r.rid)])
  );
  const gestionados = new Set([...productos].filter(([, rid]) => porServicio.has(rid)).map(([pid]) => pid));
  const vivos = new Set(
    db.prepare(`SELECT ProductID AS id FROM Productos WHERE empresa_id = ?`).all(EMPRESA_CON_GRUPOS).map((r) => String(r.id))
  );
  return { porServicio, productos, gestionados, existe: (pid) => vivos.has(String(pid)) };
}

/**
 * Recalcula service_products de un servicio a partir de su regla.
 * Si el servicio no tiene la regla definida no se toca nada: devuelve null.
 *
 * Por defecto SOLO AGREGA: completa con lo que falta del rubro elegido y no
 * le saca a un servicio lo que ya tenia cargado. Fue un pedido explicito del
 * usuario: los servicios vienen con anos de carga manual y quitar algo sin
 * que lo pidan es peor que dejar uno de mas. Para limpiar lo que no
 * corresponde hay que pedirlo con quitarSobrantes.
 */
export function recalcularInsumosDeServicio(servicioId, ctx = null, { quitarSobrantes = false } = {}) {
  ensureRubrosInsumos();
  ensureServiceProductsPivot();
  const det = detectSPCols();
  if (!det) return null;

  const srv = db.prepare(`SELECT rubros_definidos, empresa_id FROM Servicios WHERE CAST(ServiciosID AS INTEGER) = CAST(? AS INTEGER)`).get(sidTexto(servicioId));
  if (!srv) return null;
  if (Number(srv.empresa_id) !== EMPRESA_CON_GRUPOS) return null;
  if (srv.rubros_definidos == null) return null;

  const c = ctx || contextoRegla();
  const { deseados, quita } = reglaDelServicio(servicioId, c);
  const sid = sidTexto(servicioId);
  const actuales = new Set(
    db.prepare(`SELECT ${det.prod} AS pid FROM service_products WHERE CAST(${det.srv} AS INTEGER) = CAST(? AS INTEGER)`)
      .all(sid).map((r) => String(r.pid))
  );

  const ins = db.prepare(`INSERT OR IGNORE INTO service_products (${det.srv}, ${det.prod}) VALUES (?, ?)`);
  const del = db.prepare(`DELETE FROM service_products WHERE CAST(${det.srv} AS INTEGER) = CAST(? AS INTEGER) AND CAST(${det.prod} AS TEXT) = CAST(? AS TEXT)`);
  const vis = db.prepare(`INSERT OR IGNORE INTO ProductRoleVisibility (product_id, role) VALUES (?, 'supervisor')`);

  return db.transaction(() => {
    let agregados = 0, quitados = 0;
    for (const pid of deseados) if (!actuales.has(pid)) { agregados += ins.run(sid, pid).changes; vis.run(pid); }
    for (const pid of actuales) {
      if (deseados.has(pid)) continue;
      // La excepcion "quita" es una orden puntual del usuario para ese
      // servicio: esa si se respeta siempre.
      const pedidoAMano = quita.has(pid);
      const sobra = c.gestionados.has(pid) && quitarSobrantes;
      if (pedidoAMano || sobra) quitados += del.run(sid, pid).changes;
    }
    return { agregados, quitados };
  })();
}

/** Qué rubros lleva un servicio. rubroIds null = volver a "sin definir". */
export function definirRubrosDeServicio(servicioId, rubroIds, { quitarSobrantes = false } = {}) {
  ensureRubrosInsumos();
  const sid = sidTexto(servicioId);
  db.transaction(() => {
    db.prepare(`DELETE FROM servicio_rubros WHERE service_id = ?`).run(sid);
    if (rubroIds == null) {
      db.prepare(`UPDATE Servicios SET rubros_definidos = NULL WHERE CAST(ServiciosID AS INTEGER) = CAST(? AS INTEGER) AND empresa_id = ?`).run(sid, EMPRESA_CON_GRUPOS);
      return;
    }
    const ins = db.prepare(`INSERT OR IGNORE INTO servicio_rubros (service_id, rubro_id) VALUES (?, ?)`);
    for (const r of rubroIds) ins.run(sid, Number(r));
    db.prepare(`UPDATE Servicios SET rubros_definidos = 1 WHERE CAST(ServiciosID AS INTEGER) = CAST(? AS INTEGER) AND empresa_id = ?`).run(sid, EMPRESA_CON_GRUPOS);
  })();
  // "Sin definir" deja la lista como está: no se recalcula.
  return rubroIds == null ? { agregados: 0, quitados: 0 } : recalcularInsumosDeServicio(sid, null, { quitarSobrantes });
}

/** Recalcula todos los servicios definidos. Se usa al cambiar un rubro. */
export function recalcularTodosLosServicios() {
  ensureRubrosInsumos();
  const ctx = contextoRegla();
  const filas = db.prepare(`
    SELECT ServiciosID AS id FROM Servicios
    WHERE empresa_id = ? AND deleted_at IS NULL AND rubros_definidos IS NOT NULL
  `).all(EMPRESA_CON_GRUPOS);

  let servicios = 0, agregados = 0, quitados = 0;
  for (const f of filas) {
    const r = recalcularInsumosDeServicio(f.id, ctx);
    if (!r) continue;
    servicios++; agregados += r.agregados; quitados += r.quitados;
  }
  return { servicios, agregados, quitados };
}

export const DEFAULT_SERVICE_PCT = 5;

function ensureBudgetPctColumn() {
  const cols = db
    .prepare(`PRAGMA table_info('service_budget')`)
    .all()
    .map((c) => String(c.name).toLowerCase());
  if (!cols.includes("maxpct")) {
    db.exec(`ALTER TABLE service_budget ADD COLUMN MaxPct REAL NOT NULL DEFAULT ${DEFAULT_SERVICE_PCT};`);
  }
}

export function ensureServiceBudgetTable() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS service_budget (
      ServicioID INTEGER PRIMARY KEY,
      Presupuesto REAL NOT NULL,
      MaxPct REAL NOT NULL DEFAULT ${DEFAULT_SERVICE_PCT}
    );
  `);
  ensureBudgetPctColumn();
  db.exec(`CREATE INDEX IF NOT EXISTS idx_srvbudget_serv ON service_budget(ServicioID);`);
}
/* ============ Mails que van a destinatarios propios ============
   Hay servicios cuyos pedidos no tienen que avisarle a los de siempre, sino a
   una lista acotada (el caso de Río Cuarto). La regla va pegada al SERVICIO y
   no al supervisor: si mañana otra persona pide para ese servicio, el mail
   sale igual. Decidido con el usuario el 20/10/2026.                       */

export function ensureMailPorServicioTable() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS servicio_mail_destino (
      ServicioID    INTEGER PRIMARY KEY,
      Destinatarios TEXT NOT NULL,
      creado_at     TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
}
ensureMailPorServicioTable();

/* ============ Río Cuarto: no pasa por el depósito central ============
   Decidido con el usuario el 16/11/2026: los pedidos de Río Cuarto no salen
   del depósito central, así que no aparecen en su panel y cuentan apenas se
   crean (Informes, API), sin descontar su stock. Antes quedaban "Por
   confirmar" para siempre: 53 de 56 nunca se confirmaron.

   Es Río Cuarto si el nombre dice R4 / RÍO IV / RIO CUARTO / IV, o la zona
   es RIO IV (así entra "GOMERIA ... RIO V", que es zona RIO IV). Es la misma
   regla con la que se cargaron los mails desviados.                        */

const NOMBRE_RIO_CUARTO = /\bR\s*[-.]?\s*4\b|\bR[IÍ]?O\s*[-.]?\s*(CUARTO|IV|4)\b|\bIV\b|R[IÍ]O\s*CUARTO/i;

export const esRioCuarto = (nombre, zona) =>
  NOMBRE_RIO_CUARTO.test(String(nombre ?? "")) || /R[IÍ]O\s*IV/i.test(String(zona ?? ""));

/** Los ids de los servicios de Río Cuarto de una empresa (sólo Kazaro tiene). */
export function idsServiciosRioCuarto(empresaId = 1) {
  try {
    return new Set(
      db.prepare(`SELECT ServiciosID AS id, ServicioNombre AS n, zona AS z FROM Servicios WHERE empresa_id = ?`)
        .all(Number(empresaId))
        .filter((s) => esRioCuarto(s.n, s.z))
        .map((s) => Number(s.id))
    );
  } catch { return new Set(); }
}

// Servicios que pueden "Repetir este pedido" y agregar insumos desde el carrito
// (decidido el 16/11/2026): los de Río Cuarto y, a mano, los de Ariel Gonzalez
// que el usuario indique. Para todos los demás está prohibido.
const REPETIR_ADEMAS = new Set([]);
export function idsServiciosConRepetir(empresaId = 1) {
  const ids = idsServiciosRioCuarto(empresaId);
  for (const id of REPETIR_ADEMAS) ids.add(id);
  if (Number(empresaId) === 1) for (const id of idsServiciosMaralim()) ids.add(id);
  return ids;
}

// "Pedidos Maralim" (19/11/2026): servicios de Ariel Gonzalez (los de Río Seco)
// que se piden desde una sección propia. Desde el 27/11/2026 tampoco pasan por
// el depósito, igual que Río Cuarto (ver idsServiciosFueraDeDeposito).
db.exec(`CREATE TABLE IF NOT EXISTS servicios_maralim (service_id INTEGER PRIMARY KEY)`);

// Pazar (empresa 2): todo servicio nuevo nace con todos los insumos activos,
// igual que el botón "todos los insumos a todos los servicios" (19/11/2026).
// Es un trigger y no código en la ruta porque los servicios se crean por tres
// lados (alta del panel, importación del Excel, integración 360).
try {
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS trg_pazar_servicio_nuevo_insumos
    AFTER INSERT ON Servicios
    WHEN NEW.empresa_id = 2
    BEGIN
      INSERT OR IGNORE INTO service_products (service_id, product_id)
      SELECT NEW.ServiciosID, ProductID FROM Productos
       WHERE empresa_id = 2 AND COALESCE(is_active, 1) = 1;
    END`);
} catch (e) {
  console.warn("[db] trigger de servicios nuevos de Pazar:", e?.message || e); // base sin Servicios todavía
}
export function idsServiciosMaralim() {
  return new Set(db.prepare(`SELECT service_id FROM servicios_maralim`).pluck().all().map(Number));
}

/**
 * Servicios cuyos pedidos NO pasan por el depósito central: cuentan al crearse
 * y no descuentan stock. Río Cuarto (16/11/2026) y Maralim, los de Río Seco de
 * Ariel Gonzalez (pedido del usuario el 27/11/2026).
 */
export function idsServiciosFueraDeDeposito(empresaId = 1) {
  const ids = idsServiciosRioCuarto(empresaId);
  if (Number(empresaId) === 1) for (const id of idsServiciosMaralim()) ids.add(id);
  return ids;
}

/**
 * Deja un pedido de Río Cuarto contado y cerrado, como si ya se hubiera
 * retirado. `cuando` es su fecha: así cae en el mes en que se pidió.
 * No toca stock: no sale del depósito central.
 */
const CONTAR_RIO_CUARTO = `
  UPDATE Pedidos
     SET Status = 'closed', cerrado = 1,
         closedat = COALESCE(closedat, @cuando), retiro_at = COALESCE(retiro_at, @cuando),
         contabilizado_at = @cuando
   WHERE PedidoID = @id AND contabilizado_at IS NULL`;

/** Los que ya estaban esperando al depósito: pasan a contados con su fecha. */
export function contarPedidosRioCuartoPendientes() {
  try {
    const ids = idsServiciosFueraDeDeposito(1);
    if (!ids.size) return 0;
    const pendientes = db.prepare(
      `SELECT PedidoID AS id, ServicioID AS s, Fecha AS f FROM Pedidos
        WHERE deleted_at IS NULL AND contabilizado_at IS NULL
          AND LOWER(COALESCE(Status,'')) IN ('revision_deposito','open','preparing')`
    ).all().filter((p) => ids.has(Number(p.s)));
    const contar = db.prepare(CONTAR_RIO_CUARTO);
    db.transaction(() => { for (const p of pendientes) contar.run({ id: p.id, cuando: p.f }); })();
    return pendientes.length;
  } catch (e) {
    console.warn("[rio cuarto] no se pudieron contar los pendientes:", e?.message || e);
    return 0;
  }
}
// Al arrancar: pone al día los que hayan quedado esperando. Si no hay, no hace nada.
{
  const n = contarPedidosRioCuartoPendientes();
  if (n) console.log(`[rio cuarto] ${n} pedidos que esperaban al depósito quedaron contados`);
}

/** A quién hay que avisarle de los pedidos de ese servicio, si hay regla. */
export function destinoMailDeServicio(servicioId) {
  try {
    const r = db.prepare(
      `SELECT Destinatarios FROM servicio_mail_destino
        WHERE CAST(ServicioID AS INTEGER) = CAST(? AS INTEGER)`
    ).get(servicioId);
    const v = String(r?.Destinatarios ?? "").trim();
    return v || null;
  } catch { return null; }
}

/* ============ Presupuesto compartido por un grupo de servicios ============
   Un servicio "padre" (MIN. EDUC - ZONA RIO IV, EPEC - ZONA F RIO IV) presta
   su presupuesto a un conjunto de servicios hijos. Lo que se controla no es
   cada pedido suelto, sino la SUMA DEL MES de todos los hermanos: es una
   bolsa común que se va gastando. Decidido con el usuario el 20/10/2026.    */

export function ensureGrupoPresupuestoTable() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS service_budget_grupo (
      ServicioID INTEGER PRIMARY KEY,   -- el hijo
      PadreID    INTEGER NOT NULL,      -- de quién sale el presupuesto
      creado_at  TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_sbg_padre ON service_budget_grupo(PadreID);
  `);
}
ensureGrupoPresupuestoTable();

/** A qué bolsa pertenece un servicio, si pertenece a alguna. */
export function grupoDeServicio(servicioId) {
  try {
    return db.prepare(
      `SELECT g.PadreID AS padreId, s.ServicioNombre AS padre,
              COALESCE(b.Presupuesto, 0) AS presupuesto
         FROM service_budget_grupo g
         JOIN Servicios s ON CAST(s.ServiciosID AS INTEGER) = CAST(g.PadreID AS INTEGER)
         LEFT JOIN service_budget b ON b.ServicioID = g.PadreID
        WHERE CAST(g.ServicioID AS INTEGER) = CAST(? AS INTEGER)`
    ).get(servicioId) || null;
  } catch { return null; }
}

/**
 * Lo que ya lleva gastado la bolsa este mes.
 *
 * Se mide con el total NETO (descontadas devoluciones y lo que no se entregó),
 * porque es lo que de verdad consumieron. El mes es el argentino: la base
 * guarda UTC y sin corregir, un pedido del día 1 a la mañana caería en el mes
 * anterior.
 */
export function gastoDelMesDelGrupo(padreId, cuando = null) {
  try {
    const mes = String(cuando || new Date().toISOString()).slice(0, 19).replace("T", " ");
    const r = db.prepare(`
      SELECT COALESCE(SUM(v.TotalNeto), 0) AS gastado
        FROM Pedidos p
        JOIN service_budget_grupo g
          ON CAST(g.ServicioID AS INTEGER) = CAST(p.ServicioID AS INTEGER)
        JOIN v_pedidos_neto v ON v.PedidoID = p.PedidoID
       WHERE g.PadreID = ? AND p.deleted_at IS NULL
         AND strftime('%Y-%m', datetime(p.Fecha, '-3 hours'))
           = strftime('%Y-%m', datetime(?, '-3 hours'))
    `).get(padreId, mes);
    return Number(r?.gastado || 0);
  } catch { return 0; }
}

/** Los hijos de una bolsa, para la pantalla de presupuestos. */
export function hijosDelGrupo(padreId) {
  try {
    return db.prepare(
      `SELECT g.ServicioID AS id, s.ServicioNombre AS nombre
         FROM service_budget_grupo g
         LEFT JOIN Servicios s ON CAST(s.ServiciosID AS INTEGER) = CAST(g.ServicioID AS INTEGER)
        WHERE g.PadreID = ? ORDER BY nombre COLLATE NOCASE`
    ).all(padreId);
  } catch { return []; }
}

export function getBudgetSettingsByServiceId(servicioId) {
  ensureServiceBudgetTable();
  try {
    // Comparar como entero: si se pasaba un Number, SQLite lo bindea como REAL y
    // CAST(? AS TEXT) daba "61.0", que no matcheaba con el "61" de la columna.
    // Resultado: el presupuesto no se encontraba nunca al llamar con número.
    const row = db.prepare(`
      SELECT Presupuesto AS budget,
             COALESCE(MaxPct, ${DEFAULT_SERVICE_PCT}) AS maxPct
      FROM service_budget
      WHERE CAST(ServicioID AS INTEGER) = CAST(? AS INTEGER)
      LIMIT 1
    `).get(servicioId);
    return {
      budget: row?.budget ?? null,
      maxPct: Number(row?.maxPct ?? DEFAULT_SERVICE_PCT),
    };
  } catch {
    return { budget: null, maxPct: DEFAULT_SERVICE_PCT };
  }
}
export function getBudgetByServiceId(servicioId) {
  return getBudgetSettingsByServiceId(servicioId).budget;
}
export function setBudgetForService(servicioId, presupuesto, maxPct = DEFAULT_SERVICE_PCT) {
  ensureServiceBudgetTable();
  const pct = Number.isFinite(Number(maxPct)) && Number(maxPct) > 0
    ? Number(maxPct)
    : DEFAULT_SERVICE_PCT;

  const insert = db.prepare(`
    INSERT OR IGNORE INTO service_budget(ServicioID, Presupuesto, MaxPct)
    VALUES(CAST(? AS TEXT), ?, ?)
  `).run(servicioId, Number(presupuesto), pct);
  if (insert.changes === 0) {
    db.prepare(`
      UPDATE service_budget SET Presupuesto = ?, MaxPct = ?
      WHERE CAST(ServicioID AS TEXT) = CAST(? AS TEXT)
    `).run(Number(presupuesto), pct, servicioId);
  }
  return getBudgetSettingsByServiceId(servicioId);
}
export function listServiceBudgets(empresaId = null) {
  ensureServiceBudgetTable();
  const spec = resolveServicesTable();
  const srvInfo = tinfo("Servicios");
  const hasEmpresa = srvInfo.some(c => c.name === "empresa_id");
  const empresaFilter = (hasEmpresa && empresaId != null)
    ? `AND s.empresa_id = ${Number(empresaId)}`
    : "";
  try {
    return db.prepare(`
      SELECT s.${spec.idCol} AS id,
             ${spec.nameExpr} AS name,
             b.Presupuesto AS budget,
             COALESCE(b.MaxPct, ${DEFAULT_SERVICE_PCT}) AS maxPct
      FROM ${spec.table} s
      LEFT JOIN service_budget b
        ON CAST(b.ServicioID AS TEXT) = CAST(s.${spec.idCol} AS TEXT)
      WHERE 1=1 ${empresaFilter}
      ORDER BY name COLLATE NOCASE
    `).all();
  } catch {
    return [];
  }
}
export function getEmployeeDisplayName(userId) {
  try {
    const row = db.prepare(`
      SELECT
        TRIM(COALESCE(Nombre,'') || ' ' || COALESCE(Apellido,'')) AS full,
        ${pickCol(tinfo("Empleados"), ["Email","email","correo","Correo"]) || "NULL"} AS Email,
        ${pickCol(tinfo("Empleados"), ["username","user","usuario","Usuario"]) || "NULL"} AS username
      FROM Empleados
      WHERE ${empleadoIdCol} = ?
      LIMIT 1
    `).get(userId);
    const full = (row?.full || "").trim();
    return full || row?.username || row?.Email || `Empleado ${userId}`;
  } catch {
    return `Empleado ${userId}`;
  }
}

export function adminListCategoriesForSelect(empresaId = null) {
  const sch = discoverCatalogSchema();
  if (!sch.ok) throw new Error(sch.reason);

  const { products, categories } = sch.tables;
  const { prodCatName, catId, catName, prodCat } = sch.cols;

  if (categories && catId && catName) {
    const catInfo = tinfo(categories);
    const hasEmpresaCat = catInfo.some(c => c.name === "empresa_id");
    const eCatFilter = (hasEmpresaCat && empresaId != null)
      ? `WHERE empresa_id = ${Number(empresaId)}`
      : "";

    return db.prepare(`
      SELECT ${catId} AS id, ${catName} AS name
      FROM ${categories}
      ${eCatFilter}
      ORDER BY ${catName} COLLATE NOCASE
    `).all();
  }

  if (prodCatName) {
    const prodInfo2 = tinfo(products);
    const hasEmpresa = prodInfo2.some(c => c.name === "empresa_id");
    const eFilter = (hasEmpresa && empresaId != null)
      ? `AND p.empresa_id = ${Number(empresaId)}`
      : "";

    return db.prepare(`
      SELECT TRIM(${prodCatName}) AS name, TRIM(${prodCatName}) AS id
      FROM ${products} p
      WHERE TRIM(IFNULL(${prodCatName}, '')) <> '' ${eFilter}
      GROUP BY TRIM(${prodCatName})
      ORDER BY TRIM(${prodCatName}) COLLATE NOCASE
    `).all();
  }

  return [];
}

export function adminCreateCategory(name, empresaId = null) {
  const sch = discoverCatalogSchema();
  if (!sch.ok) throw new Error(sch.reason);

  const { categories } = sch.tables;
  const { catId, catName } = sch.cols;

  if (!categories || !catId || !catName) {
    throw new Error("La base actual no tiene una tabla de categorias editable.");
  }

  const cleanName = String(name ?? "").trim();
  if (!cleanName) throw new Error("El nombre de la categoria es requerido.");

  const catInfo = tinfo(categories);
  const hasEmpresa = catInfo.some((c) => c.name === "empresa_id");

  const existing = hasEmpresa && empresaId != null
    ? db.prepare(`
        SELECT ${catId} AS id, ${catName} AS name
        FROM ${categories}
        WHERE lower(trim(${catName})) = lower(trim(?))
          AND empresa_id = ?
        LIMIT 1
      `).get(cleanName, Number(empresaId))
    : db.prepare(`
        SELECT ${catId} AS id, ${catName} AS name
        FROM ${categories}
        WHERE lower(trim(${catName})) = lower(trim(?))
        LIMIT 1
      `).get(cleanName);

  if (existing) return { ...existing, created: false };

  const cols = [catName];
  const vals = ["?"];
  const args = [cleanName];

  if (hasEmpresa && empresaId != null) {
    cols.push("empresa_id");
    vals.push("?");
    args.push(Number(empresaId));
  }

  const info = db
    .prepare(`INSERT INTO ${categories} (${cols.join(", ")}) VALUES (${vals.join(", ")})`)
    .run(...args);

  const inserted = db.prepare(`
    SELECT ${catId} AS id, ${catName} AS name
    FROM ${categories}
    WHERE CAST(${catId} AS TEXT) = CAST(? AS TEXT)
    LIMIT 1
  `).get(info.lastInsertRowid);

  return {
    id: inserted?.id ?? info.lastInsertRowid,
    name: inserted?.name ?? cleanName,
    created: true,
  };
}

export function adminDeleteCategory(categoryId, empresaId = null) {
  const sch = discoverCatalogSchema();
  if (!sch.ok) throw new Error(sch.reason);

  const { products, categories } = sch.tables;
  const { prodCat, catId, catName } = sch.cols;

  if (!categories || !catId || !catName) {
    throw new Error("La base actual no tiene una tabla de categorias editable.");
  }

  const id = String(categoryId ?? "").trim();
  if (!id) throw new Error("La categoria es requerida.");

  const catInfo = tinfo(categories);
  const hasEmpresa = catInfo.some((c) => c.name === "empresa_id");

  const existing = hasEmpresa && empresaId != null
    ? db.prepare(`
        SELECT ${catId} AS id, ${catName} AS name
        FROM ${categories}
        WHERE CAST(${catId} AS TEXT) = CAST(? AS TEXT)
          AND empresa_id = ?
        LIMIT 1
      `).get(id, Number(empresaId))
    : db.prepare(`
        SELECT ${catId} AS id, ${catName} AS name
        FROM ${categories}
        WHERE CAST(${catId} AS TEXT) = CAST(? AS TEXT)
        LIMIT 1
      `).get(id);

  if (!existing) throw new Error("Categoría no encontrada.");

  if (prodCat) {
    const inUse = db.prepare(`
      SELECT COUNT(*) AS count
      FROM ${products}
      WHERE CAST(${prodCat} AS TEXT) = CAST(? AS TEXT)
    `).get(id);

    const usedCount = Number(inUse?.count || 0);
    if (usedCount > 0) {
      throw new Error(`No se puede eliminar la categoría porque ${usedCount} producto(s) la están usando.`);
    }
  }

  const info = hasEmpresa && empresaId != null
    ? db.prepare(`
        DELETE FROM ${categories}
        WHERE CAST(${catId} AS TEXT) = CAST(? AS TEXT)
          AND empresa_id = ?
      `).run(id, Number(empresaId))
    : db.prepare(`
        DELETE FROM ${categories}
        WHERE CAST(${catId} AS TEXT) = CAST(? AS TEXT)
      `).run(id);

  if (!info.changes) throw new Error("No se pudo eliminar la categoría.");

  return { id: existing.id, name: existing.name, deleted: true };
}

export function adminGetProductById(id, empresaId) {
  const sch = discoverCatalogSchema();
  if (!sch.ok) throw new Error(sch.reason);

  const { products } = sch.tables;
  const { prodId, prodName, prodPrice, prodStock, prodCode, prodCat, prodCatName } = sch.cols;

  const priceExpr = prodPrice ? `p.${prodPrice} AS price` : `NULL AS price`;
  const codeExpr  = prodCode  ? `p.${prodCode}  AS code`  : `NULL AS code`;
  const catExpr   = prodCat   ? `p.${prodCat}   AS categoryId` : (prodCatName ? `p.${prodCatName} AS categoryName` : `NULL AS categoryName`);
  const stockExpr = prodStock ? `COALESCE(p.${prodStock}, 0) AS stock` : `NULL AS stock`;

  const prodCols = db.prepare(`PRAGMA table_info(${products})`).all().map(c => c.name.toLowerCase());
  const hasEmpresa = prodCols.includes("empresa_id");
  const empresaFilter = hasEmpresa && empresaId != null ? `AND p.empresa_id = @empresaId` : "";

  const sql = `
    SELECT
      p.${prodId}   AS id,
      p.${prodName} AS name,
      ${priceExpr},
      ${stockExpr},
      ${codeExpr},
      ${catExpr}
      ${prodCols.includes("retornable") ? ", COALESCE(p.retornable, 0) AS retornable" : ""}
      ${prodCols.includes("codigo_barra") ? ", p.codigo_barra AS codigoBarra" : ""}
      ${prodCols.includes("marca_id") ? ", p.marca_id AS marcaId, p.unidad_id AS unidadId" : ""}
      ${prodCols.includes("computa_siempre_desde") ? ", p.computa_siempre_desde AS computaSiempreDesde" : ""}
    FROM ${products} p
    WHERE (CAST(p.${prodId} AS TEXT) = CAST(@id AS TEXT) OR rowid = @id) ${empresaFilter}
    LIMIT 1
  `;
  return db.prepare(sql).get({ id, empresaId });
}
export function adminCreateProduct(fields = {}) {
  const sch = discoverCatalogSchema();
  if (!sch.ok) throw new Error(sch.reason);

  const { products } = sch.tables;
  const { prodName, prodPrice, prodStock, prodCode, prodCat, prodCatName, prodId } = sch.cols;

  if (!prodName) throw new Error("No se detectó columna de nombre en productos.");

  const cols = [];
  const vals = [];
  const args = [];

  cols.push(prodName); vals.push("?"); args.push(String(fields.name ?? "").trim());
  if (prodPrice && fields.price != null) { cols.push(prodPrice); vals.push("?"); args.push(Number(fields.price) || 0); }
  if (prodStock && fields.stock != null) { cols.push(prodStock); vals.push("?"); args.push(Math.max(0, parseInt(fields.stock) || 0)); }
  if (prodCode  && fields.code  != null) { cols.push(prodCode);  vals.push("?"); args.push(String(fields.code)); }

  if (prodCat && fields.categoryId != null) {
    cols.push(prodCat); vals.push("?"); args.push(fields.categoryId);
  } else if (!prodCat && prodCatName && fields.categoryName != null) {
    cols.push(prodCatName); vals.push("?"); args.push(String(fields.categoryName).trim());
  }

  const prodInfo = tinfo(products);
  const hasEmpresa = prodInfo.some(c => c.name === "empresa_id");
  if (hasEmpresa && fields.empresaId != null) {
    cols.push("empresa_id"); vals.push("?"); args.push(Number(fields.empresaId));
  }

  const sql = `INSERT INTO ${products} (${cols.join(",")}) VALUES (${vals.join(",")})`;
  const info = db.prepare(sql).run(...args);

  const selCols = [
    `${prodId} AS id`,
    `${prodName} AS name`,
    prodPrice ? `${prodPrice} AS price` : `NULL AS price`,
    prodStock ? `${prodStock} AS stock` : `NULL AS stock`,
    prodCode  ? `${prodCode} AS code`  : `NULL AS code`,
    prodCat   ? `${prodCat} AS categoryId` : (prodCatName ? `${prodCatName} AS categoryName` : `NULL AS categoryName`),
  ].join(", ");

  return db.prepare(`SELECT ${selCols} FROM ${products} WHERE ${prodId} = ?`).get(info.lastInsertRowid);
}
export function adminUpdateProduct(id, fields = {}) {
  const sch = discoverCatalogSchema();
  if (!sch.ok) throw new Error(sch.reason);

  const { products } = sch.tables;
  const { prodId, prodName, prodPrice, prodStock, prodCode, prodCat, prodCatName } = sch.cols;

  const set = [];
  const args = [];

  if (fields.name != null && prodName)  { set.push(`${prodName} = ?`);  args.push(String(fields.name).trim()); }
  if (fields.price != null && prodPrice){ set.push(`${prodPrice} = ?`); args.push(Number(fields.price) || 0); }
  if (fields.code  != null && prodCode) { set.push(`${prodCode}  = ?`); args.push(String(fields.code)); }

  if (prodCat && fields.categoryId !== undefined) {
    set.push(`${prodCat} = ?`); args.push(fields.categoryId);
  } else if (!prodCat && prodCatName && fields.categoryName !== undefined) {
    set.push(`${prodCatName} = ?`); args.push(String(fields.categoryName).trim());
  }

  const wantsStock = fields.stock != null && !Number.isNaN(Number(fields.stock));
  if (wantsStock && prodStock) {
    set.push(`${prodStock} = ?`);
    args.push(Math.max(0, parseInt(fields.stock, 10) || 0));
  }

  if (set.length) {
    db.prepare(`UPDATE ${products} SET ${set.join(", ")} WHERE ${prodId} = ? OR rowid = ?`).run(...args, id, id);
  }

  const priceExpr = prodPrice ? `p.${prodPrice} AS price` : `NULL AS price`;
  const codeExpr  = prodCode  ? `p.${prodCode}  AS code`  : `NULL AS code`;
  const catExpr   = prodCat   ? `p.${prodCat}   AS categoryId` : (prodCatName ? `p.${prodCatName} AS categoryName` : `NULL AS categoryName`);
  const stockExpr = prodStock ? `COALESCE(p.${prodStock}, 0) AS stock` : `NULL AS stock`;

  const sql = `
    SELECT
      p.${prodId}   AS id,
      p.${prodName} AS name,
      ${priceExpr},
      ${stockExpr},
      ${codeExpr},
      ${catExpr}
    FROM ${products} p
    WHERE CAST(p.${prodId} AS TEXT) = CAST(? AS TEXT) OR rowid = ?
    LIMIT 1
  `;
  return db.prepare(sql).get(id, id);
  
}
/* ============ Registro de actividad ============
   Una fila por cada acción que modifica algo (POST/PUT/PATCH/DELETE) y por cada
   intento de entrada. Lo escribe requireAuth para todas las rutas: así ninguna
   queda afuera por olvido. No guarda cuerpos: ahí pueden ir contraseñas. */
db.exec(`
  CREATE TABLE IF NOT EXISTS actividad (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    fecha       TEXT NOT NULL DEFAULT (datetime('now')),
    empresa_id  INTEGER,
    empleado_id INTEGER,
    usuario     TEXT,
    metodo      TEXT NOT NULL,
    ruta        TEXT NOT NULL,
    estado      INTEGER,
    ip          TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_actividad_empresa_fecha ON actividad(empresa_id, fecha);
  CREATE INDEX IF NOT EXISTS idx_actividad_usuario ON actividad(usuario);
`);

export function registrarActividad({ empresaId = null, empleadoId = null, usuario = null, metodo, ruta, estado = null, ip = null }) {
  try {
    db.prepare(`INSERT INTO actividad (empresa_id, empleado_id, usuario, metodo, ruta, estado, ip) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(empresaId, empleadoId, usuario, String(metodo), String(ruta).slice(0, 300), estado, ip);
  } catch (e) {
    // Que el registro falle nunca puede frenar lo que la persona estaba haciendo.
    console.warn("[actividad] no se pudo registrar:", e?.message || e);
  }
}

export function audit({ empresaId = null, usuario = null, accion, entidad = null, entidadId = null, detalle = null }) {
  try {
    db.prepare(
      `INSERT INTO audit_log (empresa_id, usuario, accion, entidad, entidad_id, detalle)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).run(empresaId, usuario, accion, entidad, entidadId == null ? null : String(entidadId), detalle);
  } catch (e) {
    console.warn("[audit] no se pudo registrar:", e?.message || e);
  }
}

import("./warehouses.js")
  .then((mod) => {
    globalThis.__warehousesModule = mod;
    try {
      mod.ensureWarehouseSeed();
      console.log("[db] warehouses inicializado");
    } catch (e) {
      console.error("[db] warehouse seed error:", e?.message || e);
    }
  })
  .catch((e) => {
    console.error("[db] no se pudo cargar warehouses.js:", e?.message || e);
  });