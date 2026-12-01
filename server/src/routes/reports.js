// server/src/routes/reports.js
// Combinado: reportes completos de main (general, anual, depósitos, categoría)
// + filtrado por empresa_id (Kazaro=1 ve lo suyo, Pazar=2 lo suyo).
import { Router } from "express";
import XLSX from "xlsx";
import {
  db,
  getBudgetByServiceId,
  getServiceNameById,
  getServiceById,
  getEmployeeDisplayName,
  CATEGORIAS_SEPARADAS,
  grupoDeServicio,
  gastoDelMesDelGrupo,
  stockCritico,
} from "../db.js";
import { requireAuth, requireRole } from "../middleware/auth.js";
import {
  listWarehouses,
  getWarehouseById,
  listWarehouseChildServices,
} from "../warehouses.js";

const router = Router();
const mustBeAdmin = [requireAuth, requireRole(["admin", "Admin"])];

// ── Helpers internos ──────────────────────────────────────────
function _tinfo(table) {
  try { return db.prepare(`PRAGMA table_info(${table})`).all(); }
  catch { return []; }
}
function _norm(s) {
  return String(s ?? "").normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase().trim();
}
function _pickCol(info, candidates) {
  const names = info.map((c) => c.name);
  for (const cand of candidates) {
    const n = names.find((nm) => _norm(nm) === _norm(cand));
    if (n) return n;
  }
  return null;
}

// Empresa del usuario logueado (1 = Kazaro por defecto)
function getEmpresaId(req) {
  return req.user?.empresaId ?? 1;
}

// Nombre de la empresa, para que el informe diga de quién es. Dos informes del
// mismo período se llamaban igual y era imposible distinguirlos en Descargas.
function nombreEmpresa(empresaId) {
  try {
    const r = db.prepare(`SELECT nombre, slug FROM Empresas WHERE EmpresaID = ?`).get(Number(empresaId));
    if (r?.nombre) return { nombre: String(r.nombre), slug: String(r.slug || r.nombre).toLowerCase() };
  } catch { /* si no existe la tabla, se usa el id */ }
  return { nombre: `Empresa ${empresaId}`, slug: `empresa${empresaId}` };
}
// Filtro SQL por empresa para la tabla dada (si la columna existe)
function empresaFilter(table, empresaId, alias = "") {
  try {
    const cols = _tinfo(table).map(c => c.name.toLowerCase());
    const prefix = alias ? `${alias}.` : "";
    let out = "";
    if (cols.includes("empresa_id")) out += ` AND ${prefix}empresa_id = ${Number(empresaId)}`;
    if (cols.includes("deleted_at")) out += ` AND ${prefix}deleted_at IS NULL`;
    // Los pedidos recién se toman para informes cuando quedan contabilizados:
    // administrativos al crearse, y los de supervisor recién al marcarse retirado
    // (ahí se descuenta el stock y se toma el detalle final del remito).
    if (String(table).toLowerCase() === "pedidos" && cols.includes("contabilizado_at")) {
      out += ` AND ${prefix}contabilizado_at IS NOT NULL`;
    } else if (String(table).toLowerCase() === "pedidos" && cols.includes("status")) {
      out += ` AND LOWER(COALESCE(${prefix}Status,'')) <> 'revision_deposito'`;
    }
    return out;
  } catch { return ""; }
}

function resolveServicesTableLocal() {
  const table = "Servicios";
  const info  = _tinfo(table);
  if (!info.length) return null;
  const idCol   = info.find(c => c.pk === 1)?.name || "ServiciosID";
  const nameCol = info.some(c => c.name === "ServicioNombre") ? "ServicioNombre"
                : _pickCol(info, ["Nombre","Servicio","Descripcion","Detalle","NombreServicio"]) || idCol;
  const nameExpr = `COALESCE(NULLIF(TRIM(s.${nameCol}), ''), CAST(s.${idCol} AS TEXT))`;
  return { table, idCol, nameCol, nameExpr };
}

// Límites del mes ARGENTINO expresados en UTC, que es como guarda las fechas la
// base. Argentina es UTC-3, así que el 1° a las 00:00 local son las 03:00 UTC.
// Antes se usaba 00:00 UTC: un pedido hecho el último día del mes después de las
// 21:00 caía en el mes siguiente del informe.
function monthRange(y, m) {
  const now   = new Date();
  const year  = Number(y)  || now.getFullYear();
  const month = Number(m)  || now.getMonth() + 1;
  const start = new Date(Date.UTC(year, month - 1, 1, 3, 0, 0));
  const end   = new Date(Date.UTC(year, month,     1, 3, 0, 0));
  const fmt   = (d) => d.toISOString().slice(0, 19).replace("T", " ");
  return { year, month, start: fmt(start), end: fmt(end) };
}

const ahoraUtc = () => new Date().toISOString().slice(0, 19).replace("T", " ");

/**
 * Hasta dónde comparar el período anterior. Con el mes en curso se toma el
 * mismo tramo: el día 1 contra un mes entero daba siempre una caída del 99%.
 */
function mismoTramo(start, end, anterior) {
  const ahora = ahoraUtc();
  if (ahora >= end || ahora <= start) return anterior.end;
  const ms = (s) => Date.parse(s.replace(" ", "T") + "Z");
  const tope = new Date(ms(anterior.start) + ms(ahora) - ms(start)).toISOString().slice(0, 19).replace("T", " ");
  return tope < anterior.end ? tope : anterior.end;
}

function resolveServiceName(servicioId) {
  const sid = String(servicioId ?? "").trim();
  if (!sid) return "—";
  const key = /^\d+$/.test(sid) ? Number(sid) : sid;
  try { return getServiceNameById(key) || getServiceById(key)?.name || "—"; }
  catch { return getServiceNameById(key) || "—"; }
}

function resolveProductsTableLocal() {
  const table = "Productos";
  const info  = _tinfo(table);
  if (!info.length) return null;
  const idCol    = _pickCol(info, ["ProductosID","ProductoID","IdProducto","product_id","id"]) || info.find((c) => c.pk === 1)?.name || "ProductoID";
  const codeCol  = _pickCol(info, ["Codigo","Code","SKU","sku","codigo"]) || null;
  const priceCol = _pickCol(info, ["Precio","PrecioUnitario","price","precio"]) || null;
  const stockCol = _pickCol(info, ["Stock","Existencia","Cantidad","Disponibilidad","stock"]) || null;
  let nameCol    = _pickCol(info, ["Nombre","Producto","ProductoNombre","NombreProducto","Descripcion","Detalle","Denominacion","Articulo","Item","Insumo","name"]);
  if (!nameCol) {
    const excluded = new Set([idCol, codeCol, priceCol, stockCol].filter(Boolean));
    const textCandidate = info.find((c) => !excluded.has(c.name) && /CHAR|TEXT|CLOB/i.test(String(c.type || "")));
    if (textCandidate) nameCol = textCandidate.name;
  }
  if (!nameCol) nameCol = codeCol || idCol;
  return { table, idCol, nameCol, codeCol, priceCol, stockCol };
}

function resolveEmployeesTableLocal() {
  const table      = "Empleados";
  const info       = _tinfo(table);
  if (!info.length) return null;
  const idCol      = _pickCol(info, ["EmpleadosID","EmpleadoID","IdEmpleado","empleado_id","id"]) || info.find((c) => c.pk === 1)?.name || "EmpleadoID";
  const nombreCol  = _pickCol(info, ["Nombre","nombre","Name","name","FirstName"]);
  const apellidoCol= _pickCol(info, ["Apellido","apellido","LastName","Apellidos"]);
  const usernameCol= _pickCol(info, ["username","usuario","Usuario","user"]);
  let fullNameExpr;
  if (nombreCol && apellidoCol) {
    fullNameExpr = `TRIM(COALESCE(NULLIF(TRIM(e.${apellidoCol}),''),'') || CASE WHEN NULLIF(TRIM(e.${apellidoCol}),'') IS NOT NULL AND NULLIF(TRIM(e.${nombreCol}),'') IS NOT NULL THEN ', ' ELSE '' END || COALESCE(NULLIF(TRIM(e.${nombreCol}),''),''))`;
  } else if (apellidoCol) { fullNameExpr = `TRIM(e.${apellidoCol})`; }
  else if (nombreCol)     { fullNameExpr = `TRIM(e.${nombreCol})`; }
  else if (usernameCol)   { fullNameExpr = `TRIM(e.${usernameCol})`; }
  else                    { fullNameExpr = `CAST(e.${idCol} AS TEXT)`; }
  const pedidosInfo  = _tinfo("Pedidos");
  const pedidosRolCol= _pickCol(pedidosInfo, ["Rol","rol","role","Role"]);
  return { table, idCol, fullNameExpr, pedidosRolCol };
}

/* =====================================================================
   FILTRO DEL REPORTE GENERAL (excluye depósitos y categorías separadas)
   ===================================================================== */
// La lista vive en db.js: es la misma que decide que los uniformes no consumen
// el presupuesto del servicio. Un solo lugar para no divergir.

function buildGeneralReportFilter() {
  const exclusions = [];
  const params = [];

  // 1) Excluir pedidos de servicios hijos de depósitos
  try {
    const childServiceIds = db.prepare(`
      SELECT DISTINCT CAST(service_id AS TEXT) AS sid FROM warehouse_services
    `).all().map(r => r.sid);
    if (childServiceIds.length) {
      const placeholders = childServiceIds.map(() => "?").join(",");
      exclusions.push(`AND (p.ServicioID IS NULL OR CAST(p.ServicioID AS TEXT) NOT IN (${placeholders}))`);
      params.push(...childServiceIds);
    }
  } catch (e) { /* tabla no existe → no filtramos */ }

  // 2) Las categorías separadas (Uniformes) NO se excluyen acá: se excluyen por
  //    ÍTEM (ver filtroItemsSinCategoriaSeparada). Antes se descartaba el pedido
  //    entero si tenía aunque sea un uniforme, y con él se perdían sus insumos.

  return { sqlExclusions: exclusions.join(" "), params };
}

/**
 * Filtro a nivel ÍTEM para dejar afuera las categorías que tienen informe
 * aparte (Uniformes). Se aplica sobre el alias de v_pedido_items_neto, así un
 * pedido mixto aporta sus insumos al informe general y sus uniformes al informe
 * de Uniformes, sin perderse ni mezclarse.
 */
function filtroItemsSinCategoriaSeparada(alias = "i") {
  try {
    const normalize = (s) => String(s || "").normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase().trim();
    const catRows = db.prepare(`SELECT CategoriaID AS id, CategoriaNombre AS name FROM Categorias`).all();
    const ids = catRows
      .filter((r) => CATEGORIAS_SEPARADAS.some((c) => normalize(c) === normalize(r.name)))
      .map((r) => String(r.id));
    if (!ids.length) return { sql: "", params: [] };

    const prod = resolveProductsTableLocal();
    if (!prod) return { sql: "", params: [] };
    const catCol = _pickCol(_tinfo(prod.table), ["CategoriaID", "IdCategoria", "categoria_id"]);
    if (!catCol) return { sql: "", params: [] };

    return {
      // NOT IN y no NOT EXISTS: así la lista se arma una sola vez. Antes se
      // recorría Productos por cada renglón y el informe tardaba 13 segundos.
      sql: ` AND COALESCE(CAST(${alias}.ProductoID AS TEXT), '') NOT IN (
        SELECT CAST(pr_x.${prod.idCol} AS TEXT) FROM ${prod.table} pr_x
        WHERE pr_x.${prod.idCol} IS NOT NULL
          AND CAST(pr_x.${catCol} AS TEXT) IN (${ids.map(() => "?").join(",")})
      )`,
      params: ids,
    };
  } catch (e) {
    console.warn("[reports] filtroItemsSinCategoriaSeparada:", e?.message || e);
    return { sql: "", params: [] };
  }
}

/* ======================= LISTA DE SERVICIOS ======================= */
router.get("/services", mustBeAdmin, (req, res) => {
  const empresaId = getEmpresaId(req);
  const spec      = resolveServicesTableLocal();
  const eFilter   = empresaFilter("Servicios", empresaId, "s");

  if (spec) {
    try {
      const rows = db.prepare(`
        SELECT CAST(s.${spec.idCol} AS TEXT) AS id, ${spec.nameExpr} AS name
        FROM ${spec.table} s WHERE 1=1 ${eFilter}
        ORDER BY name COLLATE NOCASE
      `).all();
      return res.json(rows.map((r) => ({ id: r.id, name: r.name })));
    } catch (e) { console.error("[reports] GET /services error:", e); }
  }

  try {
    const pedEFilter = empresaFilter("Pedidos", empresaId);
    const rows = db.prepare(`
      SELECT DISTINCT CAST(COALESCE(ServicioID,'') AS TEXT) AS id
      FROM Pedidos WHERE COALESCE(ServicioID,'') <> '' ${pedEFilter} ORDER BY id
    `).all();
    return res.json(rows.map((r) => ({ id: r.id, name: resolveServiceName(r.id) })));
  } catch (e) {
    console.error("[reports] GET /services fallback error:", e);
    return res.json([]);
  }
});

/* ======================= MENSUAL (GENERAL) ======================= */
router.get("/monthly", mustBeAdmin, (req, res) => {
  const { year, month, start, end } = monthRange(req.query.year, req.query.month);
  const empresaId = getEmpresaId(req);
  const ef        = empresaFilter("Pedidos", empresaId, "p");

  try {
    // Filtro de pedidos (servicios de depósito) + filtro de ítems (Uniformes,
    // que tienen su propio informe). Todo el informe general se calcula a nivel
    // ÍTEM, así un pedido mixto aporta sólo sus insumos y no se pierde nada.
    const { sqlExclusions, params: exclusionParams } = buildGeneralReportFilter();
    const { sql: sinCat, params: catParams } = filtroItemsSinCategoriaSeparada("i");
    const allExcl = `${ef} ${sqlExclusions} ${sinCat}`;
    const extraParams = [...exclusionParams, ...catParams];

    const runSql = (sql, ...before) => db.prepare(sql).get(...before, ...extraParams);
    const runAll = (sql, ...before) => db.prepare(sql).all(...before, ...extraParams);

    // Base común: ítems (sin uniformes) unidos a su pedido.
    const DESDE_ITEMS = `FROM v_pedido_items_neto i JOIN Pedidos p ON p.PedidoID = i.PedidoID
      WHERE p.Fecha >= ? AND p.Fecha < ? ${allExcl} AND i.Cantidad > 0`;

    const totalsDe = (desde, hasta) => {
      const r = runSql(`
        SELECT COUNT(DISTINCT p.PedidoID) AS ordersCount,
               COALESCE(SUM(i.Cantidad),0) AS itemsCount,
               COALESCE(SUM(i.Subtotal),0) AS amount
        ${DESDE_ITEMS}
      `, desde, hasta) || {};
      return {
        ordersCount: Number(r.ordersCount || 0),
        itemsCount: Number(r.itemsCount || 0),
        amount: Number(r.amount || 0),
      };
    };

    const totals = totalsDe(start, end);

    const top_services = runAll(`
      SELECT COALESCE(p.ServicioID,'') AS serviceId, COUNT(DISTINCT p.PedidoID) AS pedidos,
             COALESCE(SUM(i.Cantidad),0) AS qty, COALESCE(SUM(i.Subtotal),0) AS amount
      ${DESDE_ITEMS}
      GROUP BY p.ServicioID ORDER BY amount DESC
    `, start, end).map((r) => {
      const amount = Number(r.amount || 0);
      // Presupuesto mensual del servicio, para poder mostrar cuánto lleva
      // consumido. null = no tiene presupuesto cargado.
      let budget = null;
      try { budget = r.serviceId ? (getBudgetByServiceId(r.serviceId) ?? null) : null; } catch { budget = null; }
      const presupuesto = Number(budget || 0);
      return {
        serviceId: r.serviceId || null, serviceName: resolveServiceName(r.serviceId),
        pedidos: Number(r.pedidos || 0), qty: Number(r.qty || 0), amount,
        budget: presupuesto > 0 ? presupuesto : null,
        utilization: presupuesto > 0 ? amount / presupuesto : null,
      };
    });

    const top_products = runAll(`
      SELECT COALESCE(i.ProductoID, 0) AS productId, COALESCE(MAX(i.Codigo), '') AS code, COALESCE(MAX(i.Nombre), '') AS name,
             COUNT(DISTINCT i.PedidoID) AS pedidos, COALESCE(SUM(i.Cantidad),0) AS qty, COALESCE(SUM(i.Subtotal),0) AS amount
      ${DESDE_ITEMS}
      GROUP BY i.ProductoID ORDER BY amount DESC
    `, start, end).map((r) => ({
      productId: Number(r.productId || 0), code: String(r.code || ""), name: String(r.name || ""),
      pedidos: Number(r.pedidos || 0), qty: Number(r.qty || 0), amount: Number(r.amount || 0),
    }));

    const by_day = runAll(`
      SELECT date(p.Fecha, '-3 hours') AS day, COUNT(DISTINCT p.PedidoID) AS pedidos,
             COALESCE(SUM(i.Subtotal),0) AS monto
      ${DESDE_ITEMS}
      GROUP BY day ORDER BY day
    `, start, end).map((r) => ({ day: r.day, pedidos: Number(r.pedidos || 0), monto: Number(r.monto || 0) }));

    const prevMonthRange = (() => { let pm = month - 1, py = year; if (pm <= 0) { pm = 12; py--; } return monthRange(py, pm); })();

    const enCurso = ahoraUtc() < end;
    const prevHasta = mismoTramo(start, end, prevMonthRange);

    const prev_totals = (() => {
      try { return totalsDe(prevMonthRange.start, prevHasta); }
      catch { return null; }
    })();

    return res.json({ ok: true, period: { year, month, start, end }, totals, top_services, top_products, by_day, prev_totals, en_curso: enCurso });
  } catch (e) {
    console.error("[reports] GET /monthly error:", e);
    return res.status(500).json({ error: "No se pudo construir el informe" });
  }
});

// ── Helpers forecast/anual ────────────────────────────────────
function shiftMonth(year, month, delta) {
  let y = Number(year), m = Number(month);
  m += delta;
  while (m <= 0) { m += 12; y -= 1; }
  while (m > 12) { m -= 12; y += 1; }
  return { year: y, month: m };
}
function normalizeWeights(weights, n) {
  const w = weights.slice(0, n);
  const sum = w.reduce((a, b) => a + b, 0) || 1;
  return w.map((x) => x / sum);
}
function wma(series, key, weights) {
  const w = normalizeWeights(weights, series.length);
  return series.reduce((acc, s, i) => acc + Number(s[key] || 0) * w[i], 0);
}

// Totales de un rango, calculados a nivel ÍTEM (igual que /monthly) para que el
// anual y el general den lo mismo. Con un servicio puntual no se excluyen ni
// depósitos ni Uniformes: se quiere ver todo lo de ese servicio.
function totalsForRange(start, end, serviceId, empresaId) {
  const hasService = String(serviceId ?? "").trim() !== "";
  const efP = empresaFilter("Pedidos", empresaId, "p");

  const { sqlExclusions, params: exclusionParams } = hasService
    ? { sqlExclusions: "", params: [] }
    : buildGeneralReportFilter();
  const { sql: sinCat, params: catParams } = hasService
    ? { sql: "", params: [] }
    : filtroItemsSinCategoriaSeparada("i");

  const filtroServicio = hasService ? `AND CAST(p.ServicioID AS TEXT) = CAST(? AS TEXT)` : "";
  const params = hasService
    ? [start, end, serviceId]
    : [start, end, ...exclusionParams, ...catParams];

  const r = db.prepare(`
    SELECT COUNT(DISTINCT p.PedidoID) AS ordersCount,
           COALESCE(SUM(i.Cantidad),0) AS itemsCount,
           COALESCE(SUM(i.Subtotal),0) AS amount
    FROM v_pedido_items_neto i JOIN Pedidos p ON p.PedidoID = i.PedidoID
    WHERE p.Fecha >= ? AND p.Fecha < ? ${filtroServicio} ${efP} ${sqlExclusions} ${sinCat} AND i.Cantidad > 0
  `).get(...params) || {};

  return {
    ordersCount: Number(r.ordersCount || 0),
    itemsCount: Number(r.itemsCount || 0),
    amount: Number(r.amount || 0),
  };
}

function yearlySummary(year, serviceId, empresaId, tope = "9999") {
  const months = Array.from({ length: 12 }, (_, i) => {
    const month = i + 1;
    const range = monthRange(year, month);
    const hasta = range.end < tope ? range.end : tope;
    return { month, ...totalsForRange(range.start, hasta, serviceId, empresaId) };
  });
  const totals = months.reduce((acc, row) => ({
    ordersCount: acc.ordersCount + Number(row.ordersCount || 0),
    itemsCount: acc.itemsCount + Number(row.itemsCount || 0),
    amount: acc.amount + Number(row.amount || 0),
  }), { ordersCount: 0, itemsCount: 0, amount: 0 });
  return { year, months, totals };
}

/* ======================= ANUAL ======================= */
router.get("/yearly", mustBeAdmin, (req, res) => {
  try {
    const year = Number(req.query.year) || new Date().getFullYear();
    const serviceId = req.query.serviceId ? String(req.query.serviceId) : "";
    const empresaId = getEmpresaId(req);

    if (!Number.isInteger(year) || year < 2000 || year > 2100) return res.status(400).json({ error: "Parámetro inválido: year" });

    const current = yearlySummary(year, serviceId, empresaId);
    // Con el año en curso, se compara contra el mismo tramo del año pasado.
    const ahora = ahoraUtc();
    const enCurso = ahora < monthRange(year, 12).end;
    const previous = yearlySummary(year - 1, serviceId, empresaId, enCurso ? `${year - 1}${ahora.slice(4)}` : undefined);
    return res.json({ ok: true, ...current, serviceId: serviceId || null, prev_year: previous, en_curso: enCurso });
  } catch (e) {
    console.error("[reports] GET /yearly error:", e);
    return res.status(500).json({ error: "No se pudo generar el informe anual" });
  }
});

/* ======================= FORECAST ======================= */
router.get("/forecast", mustBeAdmin, (req, res) => {
  try {
    const year      = Number(req.query.year);
    const month     = Number(req.query.month);
    const serviceId = req.query.serviceId ? String(req.query.serviceId) : "";
    const empresaId = getEmpresaId(req);

    if (!year || !month || month < 1 || month > 12) return res.status(400).json({ error: "Parámetros inválidos: year, month" });

    const weights = [0.5, 0.3, 0.2];
    // Sólo meses terminados: un mes a medio hacer tira la estimación para abajo.
    let atras = 1;
    const cerrado = (n) => { const m = shiftMonth(year, month, -n); return monthRange(m.year, m.month).end <= ahoraUtc(); };
    while (atras < 24 && !cerrado(atras)) atras += 1;
    const [p1, p2, p3] = [0, 1, 2].map((n) => shiftMonth(year, month, -atras - n));
    const r1 = monthRange(p1.year, p1.month), r2 = monthRange(p2.year, p2.month), r3 = monthRange(p3.year, p3.month);

    const s1 = totalsForRange(r1.start, r1.end, serviceId, empresaId);
    const s2 = totalsForRange(r2.start, r2.end, serviceId, empresaId);
    const s3 = totalsForRange(r3.start, r3.end, serviceId, empresaId);

    const series = [
      { year: p1.year, month: p1.month, ...s1 },
      { year: p2.year, month: p2.month, ...s2 },
      { year: p3.year, month: p3.month, ...s3 },
    ].filter(x => x.ordersCount || x.itemsCount || x.amount);

    const forecast = series.length
      ? { ordersCount: wma(series, "ordersCount", weights), itemsCount: wma(series, "itemsCount", weights), amount: wma(series, "amount", weights) }
      : { ordersCount: 0, itemsCount: 0, amount: 0 };

    return res.json({ ok: true, target: { year, month }, serviceId: serviceId || null, series, forecast, method: "WMA_3", weights });
  } catch (e) {
    console.error("[reports] GET /forecast error:", e);
    return res.status(500).json({ error: "No se pudo generar el forecast" });
  }
});

/* ======================= TRAZABILIDAD ======================= */
router.get("/traceability", mustBeAdmin, (req, res) => {
  try {
    const year  = Number(req.query.year);
    const month = Number(req.query.month);
    const top   = Math.max(1, Math.min(8, Number(req.query.top) || 8));
    const { start, end } = monthRange(year, month);
    const empresaId = getEmpresaId(req);
    const ef        = empresaFilter("Pedidos", empresaId, "p");

    const prod = resolveProductsTableLocal();
    const srv  = resolveServicesTableLocal();
    const emp  = resolveEmployeesTableLocal();

    const { sqlExclusions, params: exParams } = buildGeneralReportFilter();
    const cat = filtroItemsSinCategoriaSeparada("i");
    const exclusionParams = [...exParams, ...cat.params];
    const allExcl = `${ef} ${sqlExclusions} ${cat.sql} AND i.Cantidad > 0`;

    const outgoing = db.prepare(`
      SELECT i.ProductoID AS productId, COALESCE(MAX(TRIM(i.Codigo)),'') AS code,
             COALESCE(NULLIF(MAX(TRIM(i.Nombre)),''),'Sin nombre') AS name,
             COUNT(DISTINCT p.PedidoID) AS pedidos, COALESCE(SUM(i.Cantidad),0) AS qty, COALESCE(SUM(i.Subtotal),0) AS amount
      FROM v_pedido_items_neto i JOIN Pedidos p ON p.PedidoID = i.PedidoID
      WHERE p.Fecha >= ? AND p.Fecha < ? ${allExcl}
      GROUP BY i.ProductoID ORDER BY qty DESC, amount DESC
    `).all(start, end, ...exclusionParams).map((r) => ({
      productId: Number(r.productId || 0), code: String(r.code || ""), name: String(r.name || ""),
      pedidos: Number(r.pedidos || 0), qty: Number(r.qty || 0), amount: Number(r.amount || 0),
    }));
    // El descuento de devoluciones ya viene resuelto por v_pedido_items_neto
    // (imputado al pedido original y también sobre el importe). Antes se
    // restaba acá a mano por fecha de aprobación y sólo en la cantidad.
    const totalOutgoing = outgoing.reduce((acc, row) => ({ qty: acc.qty + Number(row.qty || 0), amount: acc.amount + Number(row.amount || 0) }), { qty: 0, amount: 0 });
    const topUsed = [...outgoing].sort((a, b) => Number(b.qty || 0) - Number(a.qty || 0)).slice(0, top);

    let topExpensive = [];
    if (prod?.priceCol) {
      const prodInfo = _tinfo(prod.table);
      const prodHasEmpresa = prodInfo.some(c => c.name.toLowerCase() === "empresa_id");
      const eProd = `WHERE COALESCE(p.is_active,1) = 1 ${prodHasEmpresa ? `AND p.empresa_id = ${Number(empresaId)}` : ""}
          ${cat.sql.replace("i.ProductoID", `p.${prod.idCol}`)}`;
      topExpensive = db.prepare(`
        SELECT p.${prod.idCol} AS productId, COALESCE(NULLIF(TRIM(p.${prod.nameCol}),''),'Sin nombre') AS name,
               ${prod.codeCol ? `COALESCE(NULLIF(TRIM(p.${prod.codeCol}),''),'')` : `''`} AS code,
               COALESCE(p.${prod.priceCol},0) AS unitPrice,
               ${prod.stockCol ? `COALESCE(p.${prod.stockCol},0)` : `0`} AS stock
        FROM ${prod.table} p ${eProd} ORDER BY unitPrice DESC, name ASC LIMIT ?
      `).all(...cat.params, top).map((r) => ({
        productId: Number(r.productId || 0), code: String(r.code || ""), name: String(r.name || ""),
        unitPrice: Number(r.unitPrice || 0), stock: Number(r.stock || 0),
        totalSpentInPeriod: outgoing.find(x => String(x.productId) === String(r.productId))?.amount || 0,
        qtyOutInPeriod:     outgoing.find(x => String(x.productId) === String(r.productId))?.qty    || 0,
      }));
    }

    // Lo que entró de verdad: ingresos con factura asociada, que es cuando sube
    // el stock. Antes se leía IncomingStock, que es lo que está POR llegar.
    const incoming = db.prepare(`
      SELECT it.producto_id AS productId, COALESCE(MAX(p.ProductName),'Sin nombre') AS name, COALESCE(MAX(p.Code),'') AS code,
             SUM(it.cantidad) AS qty, SUM(it.cantidad * COALESCE(it.precio_unitario, p.Precio, 0)) AS amount, COALESCE(MAX(p.Stock),0) AS stock
      FROM ingreso_items it
      JOIN ingresos_mercaderia g ON g.id = it.ingreso_id
      LEFT JOIN Productos p ON p.ProductID = it.producto_id
      WHERE g.empresa_id = ? AND g.facturado_at >= ? AND g.facturado_at < ? ${cat.sql.replace("i.ProductoID", "it.producto_id")}
      GROUP BY it.producto_id ORDER BY qty DESC
    `).all(empresaId, start, end, ...cat.params).map((r) => ({
      productId: Number(r.productId), code: String(r.code), name: String(r.name),
      qty: Number(r.qty), amount: Number(r.amount), unitPrice: r.qty ? r.amount / r.qty : 0, stock: Number(r.stock),
    }));
    const totalIncoming = incoming.reduce((acc, row) => ({ qty: acc.qty + Number(row.qty || 0), amount: acc.amount + Number(row.amount || 0) }), { qty: 0, amount: 0 });

    let byService = [];
    if (srv) {
      byService = db.prepare(`
        SELECT CAST(p.ServicioID AS TEXT) AS serviceId, COALESCE(${srv.nameExpr}, 'Sin servicio') AS serviceName,
               COUNT(DISTINCT p.PedidoID) AS pedidos, COALESCE(SUM(i.Cantidad),0) AS qty, COALESCE(SUM(i.Subtotal),0) AS amount
        FROM Pedidos p JOIN v_pedido_items_neto i ON i.PedidoID = p.PedidoID
        LEFT JOIN ${srv.table} s ON CAST(s.${srv.idCol} AS TEXT) = CAST(p.ServicioID AS TEXT)
        WHERE p.Fecha >= ? AND p.Fecha < ? ${allExcl}
        GROUP BY p.ServicioID ORDER BY amount DESC, qty DESC
      `).all(start, end, ...exclusionParams).map((r) => ({
        serviceId: String(r.serviceId || ""), serviceName: String(r.serviceName || "—"),
        pedidos: Number(r.pedidos || 0), qty: Number(r.qty || 0), amount: Number(r.amount || 0),
        pctAmount: totalOutgoing.amount > 0 ? (Number(r.amount || 0) / totalOutgoing.amount) * 100 : 0,
      }));
    }

    // Por el rol de cada pedido: hay gente que pide como supervisor y como administrativo.
    const byRole = db.prepare(`
      SELECT COALESCE(NULLIF(LOWER(TRIM(p.Rol)),''),'sin rol') AS rol, COUNT(DISTINCT p.EmpleadoID) AS personas,
             COUNT(DISTINCT p.PedidoID) AS pedidos, COALESCE(SUM(i.Subtotal),0) AS amount
      FROM Pedidos p JOIN v_pedido_items_neto i ON i.PedidoID = p.PedidoID
      WHERE p.Fecha >= ? AND p.Fecha < ? ${allExcl} GROUP BY 1 ORDER BY amount DESC
    `).all(start, end, ...exclusionParams);

    let supervisors = [];
    if (emp) {
      const rolSelect = emp.pedidosRolCol ? `, MAX(p.${emp.pedidosRolCol}) AS rol` : `, NULL AS rol`;
      const rawSupervisors = db.prepare(`
        SELECT CAST(p.EmpleadoID AS TEXT) AS employeeId,
               COALESCE(NULLIF(TRIM(${emp.fullNameExpr}),''), CAST(p.EmpleadoID AS TEXT)) AS employeeName ${rolSelect},
               COUNT(DISTINCT p.PedidoID) AS pedidos, COALESCE(SUM(i.Cantidad),0) AS qty, COALESCE(SUM(i.Subtotal),0) AS amount
        FROM Pedidos p JOIN v_pedido_items_neto i ON i.PedidoID = p.PedidoID
        LEFT JOIN ${emp.table} e ON CAST(e.${emp.idCol} AS TEXT) = CAST(p.EmpleadoID AS TEXT)
        WHERE p.Fecha >= ? AND p.Fecha < ? ${allExcl}
        GROUP BY p.EmpleadoID ORDER BY pedidos DESC, qty DESC, amount DESC
      `).all(start, end, ...exclusionParams);

      supervisors = rawSupervisors.map((r) => {
        const rawName = String(r.employeeName || "").trim();
        const fallback = rawName && rawName !== String(r.employeeId) ? rawName : getEmployeeDisplayName(r.employeeId);
        return {
          employeeId: String(r.employeeId || ""), employeeName: fallback || rawName || "—",
          rol: r.rol ? String(r.rol).toLowerCase().trim() : null,
          pedidos: Number(r.pedidos || 0), qty: Number(r.qty || 0), amount: Number(r.amount || 0),
        };
      });
    }

    // Lo mismo que muestra Depósito: lo que alcanza para menos de 2 meses, hoy.
    const stockAlerts = stockCritico(empresaId, 2).items;

    return res.json({
      ok: true, period: { year, month, start, end },
      summary: {
        totalIncomingQty: totalIncoming.qty, totalIncomingAmount: totalIncoming.amount,
        totalOutgoingQty: totalOutgoing.qty, totalOutgoingAmount: totalOutgoing.amount,
        balanceQty: totalIncoming.qty - totalOutgoing.qty, balanceAmount: totalIncoming.amount - totalOutgoing.amount,
      },
      incoming, outgoing, topUsed, topExpensive, byService, byRole, supervisors, stockAlerts,
    });
  } catch (e) {
    console.error("[reports] GET /traceability error:", e);
    return res.status(500).json({ error: "No se pudo construir la trazabilidad" });
  }
});

/* ======================= POR SERVICIO ======================= */
router.get("/service/:serviceId", mustBeAdmin, (req, res) => {
  const servicioId = req.params.serviceId;
  const empresaId  = getEmpresaId(req);
  const ef         = empresaFilter("Pedidos", empresaId, "p");

  const { year, month, start, end } = (() => {
    const r = monthRange(req.query.year, req.query.month);
    const startQ = req.query.start ? rangoUtcAr(String(req.query.start).trim()).desdeUtc : r.start;
    const endQ   = req.query.end   ? rangoUtcAr(null, String(req.query.end).trim()).hastaUtc : r.end;
    return { ...r, start: startQ, end: endQ };
  })();

  try {
    const serviceName = resolveServiceName(servicioId);

    const BASE = `FROM v_pedido_items_neto i JOIN Pedidos p ON p.PedidoID = i.PedidoID
      WHERE p.Fecha >= ? AND p.Fecha < ? AND CAST(p.ServicioID AS TEXT) = CAST(? AS TEXT) ${ef} AND i.Cantidad > 0`;
    const sumar = (extra = "", ...params) => db.prepare(`
      SELECT COUNT(DISTINCT p.PedidoID) AS ordersCount, COALESCE(SUM(i.Cantidad),0) AS itemsCount,
             COALESCE(SUM(i.Subtotal),0) AS amount ${BASE} ${extra}`).get(start, end, servicioId, ...params);
    const totals = sumar();

    const top_products = db.prepare(`
      SELECT COALESCE(i.ProductoID,0) AS productId, COALESCE(MAX(i.Codigo),'') AS code, COALESCE(MAX(i.Nombre),'') AS name,
             COUNT(DISTINCT i.PedidoID) AS pedidos, COALESCE(SUM(i.Cantidad),0) AS qty, COALESCE(SUM(i.Subtotal),0) AS amount
      ${BASE}
      GROUP BY i.ProductoID ORDER BY amount DESC
    `).all(start, end, servicioId).map((r) => ({
      productId: Number(r.productId || 0), code: String(r.code || ""), name: String(r.name || ""),
      pedidos: Number(r.pedidos || 0), qty: Number(r.qty || 0), amount: Number(r.amount || 0),
    }));

    const by_day = db.prepare(`
      SELECT date(p.Fecha, '-3 hours') AS day, COUNT(DISTINCT p.PedidoID) AS pedidos, COALESCE(SUM(i.Subtotal),0) AS monto
      ${BASE}
      GROUP BY day ORDER BY day
    `).all(start, end, servicioId).map((r) => ({ day: r.day, pedidos: Number(r.pedidos || 0), monto: Number(r.monto || 0) }));

    const orders = db.prepare(`
      SELECT p.PedidoID AS id, datetime(p.Fecha, '-3 hours') AS fecha, COALESCE(SUM(i.Subtotal),0) AS total
      ${BASE}
      GROUP BY p.PedidoID
      ORDER BY p.Fecha DESC
    `).all(start, end, servicioId).map((r) => ({ id: Number(r.id), fecha: r.fecha, total: Number(r.total) }));

    // Los uniformes no consumen presupuesto. Si comparte bolsa con otros
    // servicios, lo que cuenta es lo gastado entre todos.
    const grupo  = grupoDeServicio(servicioId);
    const sinCat = filtroItemsSinCategoriaSeparada("i");
    const budget = grupo ? grupo.presupuesto : getBudgetByServiceId(servicioId);
    const usado  = grupo ? gastoDelMesDelGrupo(grupo.padreId, start) : sumar(sinCat.sql, ...sinCat.params).amount;
    const utilization = budget && budget > 0 ? usado / budget : null;

    return res.json({
      ok: true, period: { year, month, start, end },
      service: { id: servicioId, name: serviceName, budget: budget ?? null, usado, bolsa: grupo?.padre ?? null, utilization },
      totals, top_products, by_day, orders,
    });
  } catch (e) {
    console.error("[reports] GET /service/:serviceId error:", e);
    return res.status(500).json({ error: "No se pudo construir el informe del servicio" });
  }
});

/* ======================= DEPÓSITOS (WAREHOUSES) ======================= */
const depositoDeLaEmpresa = (w, req) => !!db.prepare(
  `SELECT 1 FROM Servicios WHERE CAST(ServiciosID AS INTEGER) = CAST(? AS INTEGER) AND empresa_id = ?`
).get(w.linkedServiceId, getEmpresaId(req));

router.get("/warehouses", mustBeAdmin, (req, res) => {
  try {
    const rows = listWarehouses().filter((w) => depositoDeLaEmpresa(w, req));
    return res.json(rows.map(w => ({ id: w.id, name: w.name, linkedServiceId: w.linkedServiceId || null })));
  } catch (e) {
    console.error("[reports] GET /warehouses error:", e);
    return res.status(500).json({ error: "No se pudieron cargar los depósitos" });
  }
});

router.get("/warehouse/:id", mustBeAdmin, (req, res) => {
  const warehouseId = Number(req.params.id);
  if (!Number.isFinite(warehouseId)) return res.status(400).json({ error: "id de depósito inválido" });

  const warehouse = getWarehouseById(warehouseId);
  if (!warehouse || !depositoDeLaEmpresa(warehouse, req)) return res.status(404).json({ error: "Depósito no encontrado" });

  const { year, month, start, end } = (() => {
    const r = monthRange(req.query.year, req.query.month);
    const startQ = req.query.start ? rangoUtcAr(String(req.query.start).trim()).desdeUtc : r.start;
    const endQ   = req.query.end   ? rangoUtcAr(null, String(req.query.end).trim()).hastaUtc : r.end;
    return { ...r, start: startQ, end: endQ };
  })();

  try {
    // Entrada = movimientos del propio depósito; salida = los de sus servicios.
    // Corregir un pedido deja un movimiento al revés (OUT en una entrada): resta,
    // no es un despacho. Y desde 09/2026 se graban con precio 0: en ese caso
    // vale el del pedido.
    const MOV = `(SELECT m.*, es.entrada,
        m.qty * CASE WHEN (m.type = 'IN') = es.entrada THEN 1 ELSE -1 END AS cant,
        m.qty * CASE WHEN (m.type = 'IN') = es.entrada THEN 1 ELSE -1 END * COALESCE(NULLIF(m.price,0),
          (SELECT MAX(i.Precio) FROM PedidoItems i WHERE i.PedidoID = m.pedido_id AND CAST(i.ProductoID AS TEXT) = m.product_id), 0) AS monto
      FROM warehouse_movements m
      JOIN warehouses w ON w.id = m.warehouse_id
      JOIN (SELECT m2.id, CASE WHEN m2.service_id IS NULL THEN m2.type = 'IN'
              ELSE CAST(m2.service_id AS INTEGER) = CAST(w2.linked_service_id AS INTEGER) END AS entrada
            FROM warehouse_movements m2 JOIN warehouses w2 ON w2.id = m2.warehouse_id) es ON es.id = m.id
      WHERE m.warehouse_id = ? AND m.created_at >= ? AND m.created_at < ?)`;
    const totalMov = (entrada) => {
      const r = db.prepare(`SELECT COUNT(DISTINCT pedido_id) AS ordersCount, COALESCE(SUM(cant),0) AS itemsCount, COALESCE(SUM(monto),0) AS amount
        FROM ${MOV} WHERE entrada = ?`).get(warehouseId, start, end, entrada);
      return { ordersCount: Number(r.ordersCount), itemsCount: Number(r.itemsCount), amount: Number(r.amount) };
    };
    const salidas = (sql) => db.prepare(sql).all(warehouseId, start, end);

    const top_products = salidas(`
      SELECT product_id AS productId, COALESCE(MAX(code), '') AS code, COALESCE(MAX(name), '') AS name,
             COUNT(DISTINCT pedido_id) AS pedidos, SUM(cant) AS qty, SUM(monto) AS amount
      FROM ${MOV} WHERE entrada = 0 GROUP BY product_id HAVING SUM(cant) > 0 ORDER BY amount DESC, qty DESC`);

    const by_service = salidas(`
      SELECT CAST(service_id AS TEXT) AS serviceId, COUNT(DISTINCT pedido_id) AS pedidos, SUM(cant) AS qty, SUM(monto) AS amount
      FROM ${MOV} WHERE entrada = 0 GROUP BY service_id HAVING SUM(cant) > 0 ORDER BY amount DESC`)
      .map((r) => ({ ...r, serviceName: resolveServiceName(r.serviceId) }));

    const by_day = salidas(`
      SELECT date(created_at, '-3 hours') AS day, COUNT(DISTINCT pedido_id) AS pedidos, SUM(monto) AS monto, SUM(cant) AS qty
      FROM ${MOV} WHERE entrada = 0 GROUP BY day ORDER BY day`);

    const orders = salidas(`
      SELECT pedido_id AS id, datetime(MIN(created_at), '-3 hours') AS fecha, CAST(MAX(service_id) AS TEXT) AS serviceId,
             SUM(monto) AS total, SUM(cant) AS qty
      FROM ${MOV} WHERE entrada = 0 AND pedido_id IS NOT NULL GROUP BY pedido_id HAVING SUM(cant) > 0 ORDER BY fecha DESC`)
      .map((r) => ({ ...r, serviceName: resolveServiceName(r.serviceId) }));

    const current_stock = db.prepare(`
      SELECT ws.product_id AS productId, COALESCE(ws.qty, 0) AS qty,
        (SELECT m2.name FROM warehouse_movements m2 WHERE m2.warehouse_id = ws.warehouse_id AND CAST(m2.product_id AS TEXT) = CAST(ws.product_id AS TEXT) ORDER BY m2.id DESC LIMIT 1) AS name,
        (SELECT m2.code FROM warehouse_movements m2 WHERE m2.warehouse_id = ws.warehouse_id AND CAST(m2.product_id AS TEXT) = CAST(ws.product_id AS TEXT) ORDER BY m2.id DESC LIMIT 1) AS code
      FROM warehouse_stock ws WHERE ws.warehouse_id = ? ORDER BY qty DESC
    `).all(warehouseId).map(r => ({ productId: r.productId, name: String(r.name || ""), code: String(r.code || ""), stock: Number(r.qty || 0) }));

    const child_services = listWarehouseChildServices(warehouseId).map(sid => ({ serviceId: sid, serviceName: resolveServiceName(sid) }));

    return res.json({
      ok: true, period: { year, month, start, end },
      warehouse: { id: warehouse.id, name: warehouse.name, linkedServiceId: warehouse.linkedServiceId || null },
      child_services,
      totals: totalMov(0),
      totals_in: totalMov(1),
      top_products, by_service, by_day, orders, current_stock,
    });
  } catch (e) {
    console.error("[reports] GET /warehouse/:id error:", e);
    return res.status(500).json({ error: "No se pudo construir el informe del depósito" });
  }
});

/* ======================= INFORME POR CATEGORÍA (POR NOMBRE) ======================= */
router.get("/category/by-name/:name", mustBeAdmin, (req, res) => {
  const rawName = String(req.params.name || "").trim();
  if (!rawName) return res.status(400).json({ error: "nombre de categoría requerido" });

  const empresaId = getEmpresaId(req);
  const { sqlExclusions, params: exParams } = buildGeneralReportFilter();
  const ef = `${empresaFilter("Pedidos", empresaId, "p")} ${sqlExclusions} AND i.Cantidad > 0`;

  const normalize = (s) => String(s || "").normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase().trim();

  let categoryIds = [];
  let categoryName = rawName;
  try {
    // Filtrar categorías por empresa también
    const catCols = _tinfo("Categorias").map(c => c.name.toLowerCase());
    const hasCatEmpresa = catCols.includes("empresa_id");
    const catRows = hasCatEmpresa
      ? db.prepare(`SELECT CategoriaID AS id, CategoriaNombre AS name FROM Categorias WHERE empresa_id = ?`).all(empresaId)
      : db.prepare(`SELECT CategoriaID AS id, CategoriaNombre AS name FROM Categorias`).all();
    const wanted = normalize(rawName);
    const matches = catRows.filter(r => normalize(r.name) === wanted);
    if (!matches.length) return res.status(404).json({ error: `No se encontró la categoría "${rawName}"` });
    categoryIds = matches.map(r => String(r.id));
    categoryName = matches[0].name;
  } catch (e) {
    console.error("[reports] /category/by-name resolve error:", e);
    return res.status(500).json({ error: "No se pudo resolver la categoría" });
  }

  const { year, month, start, end } = (() => {
    const r = monthRange(req.query.year, req.query.month);
    const startQ = req.query.start ? rangoUtcAr(String(req.query.start).trim()).desdeUtc : r.start;
    const endQ   = req.query.end   ? rangoUtcAr(null, String(req.query.end).trim()).hastaUtc : r.end;
    return { ...r, start: startQ, end: endQ };
  })();

  try {
    const prod = resolveProductsTableLocal();
    if (!prod) return res.status(500).json({ error: "No se pudo detectar la tabla de productos" });

    const prodInfo = _tinfo(prod.table);
    const catCol = _pickCol(prodInfo, ["CategoriaID", "IdCategoria", "categoria_id"]);
    if (!catCol) return res.status(500).json({ error: "No se encontró columna de categoría en productos" });

    const catPlaceholders = categoryIds.map(() => "?").join(",");

    const totals = db.prepare(`
      SELECT COUNT(DISTINCT p.PedidoID) AS ordersCount, COALESCE(SUM(i.Cantidad), 0) AS itemsCount, COALESCE(SUM(i.Subtotal), 0) AS amount
      FROM v_pedido_items_neto i JOIN Pedidos p ON p.PedidoID = i.PedidoID
      JOIN ${prod.table} pr ON CAST(pr.${prod.idCol} AS TEXT) = CAST(i.ProductoID AS TEXT)
      WHERE p.Fecha >= ? AND p.Fecha < ? AND CAST(pr.${catCol} AS TEXT) IN (${catPlaceholders}) ${ef}
    `).get(start, end, ...categoryIds, ...exParams) || { ordersCount: 0, itemsCount: 0, amount: 0 };

    const top_products = db.prepare(`
      SELECT i.ProductoID AS productId, COALESCE(MAX(i.Codigo), '') AS code, COALESCE(MAX(i.Nombre), '') AS name,
             COUNT(DISTINCT i.PedidoID) AS pedidos, COALESCE(SUM(i.Cantidad), 0) AS qty, COALESCE(SUM(i.Subtotal), 0) AS amount
      FROM v_pedido_items_neto i JOIN Pedidos p ON p.PedidoID = i.PedidoID
      JOIN ${prod.table} pr ON CAST(pr.${prod.idCol} AS TEXT) = CAST(i.ProductoID AS TEXT)
      WHERE p.Fecha >= ? AND p.Fecha < ? AND CAST(pr.${catCol} AS TEXT) IN (${catPlaceholders}) ${ef}
      GROUP BY i.ProductoID ORDER BY amount DESC, qty DESC
    `).all(start, end, ...categoryIds, ...exParams).map(r => ({
      productId: r.productId, code: String(r.code || ""), name: String(r.name || ""),
      pedidos: Number(r.pedidos || 0), qty: Number(r.qty || 0), amount: Number(r.amount || 0),
    }));

    const by_service = db.prepare(`
      SELECT CAST(p.ServicioID AS TEXT) AS serviceId, COUNT(DISTINCT p.PedidoID) AS pedidos, COALESCE(SUM(i.Cantidad), 0) AS qty, COALESCE(SUM(i.Subtotal), 0) AS amount
      FROM v_pedido_items_neto i JOIN Pedidos p ON p.PedidoID = i.PedidoID
      JOIN ${prod.table} pr ON CAST(pr.${prod.idCol} AS TEXT) = CAST(i.ProductoID AS TEXT)
      WHERE p.Fecha >= ? AND p.Fecha < ? AND CAST(pr.${catCol} AS TEXT) IN (${catPlaceholders}) ${ef}
      GROUP BY p.ServicioID ORDER BY amount DESC
    `).all(start, end, ...categoryIds, ...exParams).map(r => ({
      serviceId: r.serviceId, serviceName: resolveServiceName(r.serviceId),
      pedidos: Number(r.pedidos || 0), qty: Number(r.qty || 0), amount: Number(r.amount || 0),
    }));

    const by_day = db.prepare(`
      SELECT date(p.Fecha, '-3 hours') AS day, COUNT(DISTINCT p.PedidoID) AS pedidos, COALESCE(SUM(i.Subtotal), 0) AS monto, COALESCE(SUM(i.Cantidad), 0) AS qty
      FROM v_pedido_items_neto i JOIN Pedidos p ON p.PedidoID = i.PedidoID
      JOIN ${prod.table} pr ON CAST(pr.${prod.idCol} AS TEXT) = CAST(i.ProductoID AS TEXT)
      WHERE p.Fecha >= ? AND p.Fecha < ? AND CAST(pr.${catCol} AS TEXT) IN (${catPlaceholders}) ${ef}
      GROUP BY day ORDER BY day
    `).all(start, end, ...categoryIds, ...exParams).map(r => ({ day: r.day, pedidos: Number(r.pedidos || 0), monto: Number(r.monto || 0), qty: Number(r.qty || 0) }));

    const orders = db.prepare(`
      SELECT p.PedidoID AS id, datetime(p.Fecha, '-3 hours') AS fecha, CAST(p.ServicioID AS TEXT) AS serviceId, COALESCE(SUM(i.Subtotal), 0) AS total, COALESCE(SUM(i.Cantidad), 0) AS qty
      FROM v_pedido_items_neto i JOIN Pedidos p ON p.PedidoID = i.PedidoID
      JOIN ${prod.table} pr ON CAST(pr.${prod.idCol} AS TEXT) = CAST(i.ProductoID AS TEXT)
      WHERE p.Fecha >= ? AND p.Fecha < ? AND CAST(pr.${catCol} AS TEXT) IN (${catPlaceholders}) ${ef}
      GROUP BY p.PedidoID ORDER BY p.Fecha DESC
    `).all(start, end, ...categoryIds, ...exParams).map(r => ({
      id: Number(r.id), fecha: r.fecha, serviceId: r.serviceId, serviceName: resolveServiceName(r.serviceId),
      total: Number(r.total || 0), qty: Number(r.qty || 0),
    }));

    const current_stock = prod.stockCol ? db.prepare(`
      SELECT pr.${prod.idCol} AS productId, COALESCE(NULLIF(TRIM(pr.${prod.nameCol}), ''), 'Sin nombre') AS name,
        ${prod.codeCol ? `COALESCE(NULLIF(TRIM(pr.${prod.codeCol}), ''), '')` : `''`} AS code,
        COALESCE(pr.${prod.stockCol}, 0) AS stock
      FROM ${prod.table} pr WHERE CAST(pr.${catCol} AS TEXT) IN (${catPlaceholders}) AND COALESCE(pr.is_active,1) = 1 ORDER BY name COLLATE NOCASE
    `).all(...categoryIds).map(r => ({ productId: r.productId, name: String(r.name || ""), code: String(r.code || ""), stock: Number(r.stock || 0) })) : [];

    return res.json({
      ok: true, period: { year, month, start, end },
      category: { name: categoryName, ids: categoryIds },
      totals: { ordersCount: Number(totals.ordersCount || 0), itemsCount: Number(totals.itemsCount || 0), amount: Number(totals.amount || 0) },
      top_products, by_service, by_day, orders, current_stock,
    });
  } catch (e) {
    console.error("[reports] GET /category/by-name error:", e);
    return res.status(500).json({ error: "No se pudo construir el informe de la categoría" });
  }
});

/* =====================================================================
   PANEL DE INFORMES (una sola fuente para todos los rankings)
   =====================================================================
   Todo sale de v_pedido_items_neto, o sea de los ÍTEMS netos de
   devoluciones aprobadas y de lo que quedó pendiente de entregar. Los
   montos se suman desde los ítems y no desde Pedidos.Total: así el total
   de un servicio siempre es igual a la suma de sus insumos, y el total
   general igual a la suma de los servicios. Leyendo Pedidos.Total, un
   pedido entregado a medias sumaría de más.

   Reglas que ya regían en los informes y se respetan:
   · Sólo pedidos contabilizados (los de supervisor, al marcarse retirados).
   · Sin los servicios que son hijos de un depósito.
   · Uniformes aparte: modo "insumos" los excluye, modo "uniformes" sólo
     los muestra.
   ===================================================================== */

/** Ítems de categorías separadas (Uniformes): incluirlos o excluirlos. */
function filtroItemsCategoria(alias, incluir) {
  const base = filtroItemsSinCategoriaSeparada(alias);
  if (!base.sql) return incluir ? { sql: " AND 1=0", params: [] } : { sql: "", params: [] };
  return incluir
    ? { sql: base.sql.replace(" NOT IN (", " IN ("), params: base.params }
    : base;
}

/** aaaa-mm-dd → límites UTC del día argentino (que arranca a las 03:00 UTC). */
function rangoUtcAr(desde, hasta) {
  const out = {};
  if (desde) out.desdeUtc = `${desde} 03:00:00`;
  if (hasta) {
    const d = new Date(`${hasta}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + 1);
    out.hastaUtc = `${d.toISOString().slice(0, 10)} 03:00:00`;
  }
  return out;
}

const ES_DIA_REP = /^\d{4}-\d{2}-\d{2}$/;

/** Arma el informe completo. La usan el endpoint JSON y el de Excel. */
function construirPanel(req) {
  {
    const empresaId = getEmpresaId(req);
    const modo = String(req.query.modo || "insumos").toLowerCase() === "uniformes" ? "uniformes" : "insumos";
    const dia = (v) => (ES_DIA_REP.test(String(v || "").trim()) ? String(v).trim() : null);

    // Por defecto, el mes en curso (día argentino).
    const hoyAr = new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 10);
    const desde = dia(req.query.desde) || `${hoyAr.slice(0, 7)}-01`;
    const hasta = dia(req.query.hasta) || hoyAr;
    if (desde > hasta) { const e = new Error("El 'desde' no puede ser posterior al 'hasta'"); e.status = 400; throw e; }

    const ef = empresaFilter("Pedidos", empresaId, "p");                    // empresa + no borrados + contabilizados
    const { sqlExclusions, params: exParams } = buildGeneralReportFilter(); // sin servicios de depósito
    const cat = filtroItemsCategoria("i", modo === "uniformes");
    const { desdeUtc, hastaUtc } = rangoUtcAr(desde, hasta);

    // Base común de todos los rankings: un solo criterio para todo.
    const BASE = (join = "") => `FROM v_pedido_items_neto i
      JOIN Pedidos p ON p.PedidoID = i.PedidoID ${join}
      WHERE p.Fecha >= ? AND p.Fecha < ? ${ef} ${sqlExclusions} ${cat.sql}
        AND i.Cantidad > 0`;
    const P = [desdeUtc, hastaUtc, ...exParams, ...cat.params];
    const q = (sql) => db.prepare(sql).all(...P);

    const kpi = db.prepare(`
      SELECT COALESCE(SUM(i.Subtotal),0) AS monto, COALESCE(SUM(i.Cantidad),0) AS unidades,
             COUNT(DISTINCT p.PedidoID) AS pedidos, COUNT(DISTINCT p.ServicioID) AS servicios,
             COUNT(DISTINCT i.ProductoID) AS insumos,
             -- Equipamiento que se prestó y volvió: las unidades ya están
             -- contadas arriba, pero su plata no es consumo. Se informa aparte
             -- para que no desaparezca del mapa.
             COALESCE(SUM(i.MontoPrestado),0) AS equipamiento,
             COALESCE(SUM(i.Prestado),0) AS unidadesEquipamiento ${BASE()}`).get(...P);

    const evolucion = q(`
      SELECT strftime('%Y-%m', datetime(p.Fecha,'-3 hours')) AS mes,
             COALESCE(SUM(i.Subtotal),0) AS monto, COALESCE(SUM(i.Cantidad),0) AS unidades,
             COUNT(DISTINCT p.PedidoID) AS pedidos ${BASE()}
      GROUP BY mes ORDER BY mes`);

    // Semana argentina que arranca el lunes: se corre la fecha hacia atrás
    // tantos días como haga falta (strftime %w: 0=domingo).
    const SEM = "date(datetime(p.Fecha,'-3 hours'), '-' || ((CAST(strftime('%w', datetime(p.Fecha,'-3 hours')) AS INTEGER) + 6) % 7) || ' days')";
    const tendencia = q(`
      SELECT ${SEM} AS semana, COALESCE(SUM(i.Subtotal),0) AS monto,
             COALESCE(SUM(i.Cantidad),0) AS unidades, COUNT(DISTINCT p.PedidoID) AS pedidos ${BASE()}
      GROUP BY semana ORDER BY semana`);

    const servicios = q(`
      SELECT CAST(p.ServicioID AS TEXT) AS id,
             COALESCE(NULLIF(TRIM(s.ServicioNombre),''), 'Sin servicio') AS nombre,
             COALESCE(SUM(i.Subtotal),0) AS monto, COALESCE(SUM(i.Cantidad),0) AS unidades,
             COALESCE(SUM(i.MontoPrestado),0) AS equipamiento,
             COUNT(DISTINCT p.PedidoID) AS pedidos, COUNT(DISTINCT i.ProductoID) AS insumos
      ${BASE("LEFT JOIN Servicios s ON s.ServiciosID = p.ServicioID")}
      GROUP BY p.ServicioID ORDER BY monto DESC`);

    const insumos = q(`
      SELECT CAST(i.ProductoID AS TEXT) AS id, MIN(i.Codigo) AS codigo, MIN(i.Nombre) AS nombre,
             COALESCE(SUM(i.Subtotal),0) AS monto, COALESCE(SUM(i.Cantidad),0) AS unidades,
             COUNT(DISTINCT p.PedidoID) AS pedidos, COUNT(DISTINCT p.ServicioID) AS servicios ${BASE()}
      GROUP BY i.ProductoID ORDER BY monto DESC`);

    const emp = resolveEmployeesTableLocal();
    const supervisores = emp ? q(`
      SELECT CAST(p.EmpleadoID AS TEXT) AS id,
             COALESCE(NULLIF(TRIM(${emp.fullNameExpr}),''), 'Empleado ' || p.EmpleadoID) AS nombre,
             MAX(COALESCE(p.Rol,'')) AS rol,
             COALESCE(SUM(i.Subtotal),0) AS monto, COALESCE(SUM(i.Cantidad),0) AS unidades,
             COUNT(DISTINCT p.PedidoID) AS pedidos, COUNT(DISTINCT p.ServicioID) AS servicios
      ${BASE(`LEFT JOIN ${emp.table} e ON e.${emp.idCol} = p.EmpleadoID`)}
      GROUP BY p.EmpleadoID ORDER BY monto DESC`) : [];

    // Qué pidió cada servicio, para poder abrir el detalle de cualquiera.
    const porServicio = q(`
      SELECT CAST(p.ServicioID AS TEXT) AS servicioId, CAST(i.ProductoID AS TEXT) AS id,
             MIN(i.Codigo) AS codigo, MIN(i.Nombre) AS nombre,
             COALESCE(SUM(i.Subtotal),0) AS monto, COALESCE(SUM(i.Cantidad),0) AS unidades ${BASE()}
      GROUP BY p.ServicioID, i.ProductoID ORDER BY monto DESC`);
    const insumosPorServicio = {};
    for (const r of porServicio) {
      (insumosPorServicio[r.servicioId] ||= []).push({
        id: r.id, codigo: r.codigo || "", nombre: r.nombre || "",
        monto: Number(r.monto || 0), unidades: Number(r.unidades || 0),
      });
    }

    /* ── Devoluciones ─────────────────────────────────────────────────
       Se cuentan por la fecha en que se pidieron, que es lo que se busca
       al preguntar "cuántas devoluciones hubo este mes". El descuento de
       los montos de arriba, en cambio, va al mes del pedido original. */
    const precios = `(SELECT PedidoID, ProductoID, MAX(Nombre) AS Nombre, MAX(Precio) AS Precio
                      FROM PedidoItems GROUP BY PedidoID, ProductoID)`;
    const catDev = { ...cat, sql: cat.sql.replace("i.ProductoID", "d.producto_id") };
    const dev = db.prepare(`
      SELECT LOWER(COALESCE(d.estado,'')) AS estado, COUNT(*) AS cantidad,
             COALESCE(SUM(d.cantidad),0) AS unidades,
             COALESCE(SUM(d.cantidad * COALESCE(pi.Precio,0)),0) AS monto
      FROM devoluciones d
      LEFT JOIN ${precios} pi ON pi.PedidoID = d.pedido_id AND pi.ProductoID = d.producto_id
      WHERE d.fecha_solicitud >= ? AND d.fecha_solicitud < ? AND COALESCE(d.empresa_id,1) = ? ${catDev.sql}
      GROUP BY LOWER(COALESCE(d.estado,''))`).all(desdeUtc, hastaUtc, empresaId, ...catDev.params);

    const devTop = db.prepare(`
      SELECT CAST(d.producto_id AS TEXT) AS id, COALESCE(MAX(pi.Nombre),'') AS nombre,
             COUNT(*) AS cantidad, COALESCE(SUM(d.cantidad),0) AS unidades,
             COALESCE(SUM(d.cantidad * COALESCE(pi.Precio,0)),0) AS monto
      FROM devoluciones d
      LEFT JOIN ${precios} pi ON pi.PedidoID = d.pedido_id AND pi.ProductoID = d.producto_id
      WHERE d.fecha_solicitud >= ? AND d.fecha_solicitud < ? AND COALESCE(d.empresa_id,1) = ?
        AND LOWER(COALESCE(d.estado,'')) = 'aprobada' ${catDev.sql}
      GROUP BY d.producto_id ORDER BY monto DESC LIMIT 10`).all(desdeUtc, hastaUtc, empresaId, ...catDev.params);

    const devServicios = db.prepare(`
      SELECT COALESCE(NULLIF(TRIM(s.ServicioNombre),''),'Sin servicio') AS nombre,
             COUNT(*) AS cantidad, COALESCE(SUM(d.cantidad),0) AS unidades
      FROM devoluciones d
      JOIN Pedidos p ON p.PedidoID = d.pedido_id
      LEFT JOIN Servicios s ON s.ServiciosID = p.ServicioID
      WHERE d.fecha_solicitud >= ? AND d.fecha_solicitud < ? AND COALESCE(d.empresa_id,1) = ?
        AND LOWER(COALESCE(d.estado,'')) = 'aprobada' ${catDev.sql}
      GROUP BY p.ServicioID ORDER BY unidades DESC LIMIT 10`).all(desdeUtc, hastaUtc, empresaId, ...catDev.params);

    const porEstado = (e) => dev.find((d) => d.estado === e) || {};
    const aprobadas = porEstado("aprobada");

    // Aviso de confianza: lo que está listo para retirar pero NO entra en este
    // informe porque nadie lo marcó como retirado. Tiene que coincidir con la
    // solapa "Listos para retirar" del depósito:
    //   - sólo lo que realmente falta: sin contabilizar. Antes contaba también
    //     pedidos del flujo viejo que ya estaban contados (se contabilizaban al
    //     crearse), y el aviso decía que faltaban cosas que no faltaban;
    //   - del mismo lado que se está mirando (insumos o uniformes), con el
    //     mismo criterio por ítem que el resto del informe;
    //   - sin los servicios hijos de depósito, que tampoco entran.
    // El monto es el de lo que se entrega (sin pendientes), al precio del pedido.
    const catPedido = filtroItemsCategoria("i", modo === "uniformes");
    const sinRetirarFilas = db.prepare(`
      SELECT p.PedidoID AS id,
             COALESCE((SELECT SUM((i.Cantidad - COALESCE(i.cantidad_pendiente,0)) * COALESCE(i.Precio,0))
                       FROM PedidoItems i WHERE i.PedidoID = p.PedidoID ${catPedido.sql}), 0) AS monto
      FROM Pedidos p
      WHERE p.Fecha >= ? AND p.Fecha < ? AND p.deleted_at IS NULL AND p.empresa_id = ?
        AND LOWER(COALESCE(p.Status,'')) = 'closed'
        AND TRIM(COALESCE(p.retiro_at,'')) = ''
        AND TRIM(COALESCE(p.contabilizado_at,'')) = ''
        ${sqlExclusions}
        AND EXISTS (SELECT 1 FROM PedidoItems i WHERE i.PedidoID = p.PedidoID ${catPedido.sql})
      ORDER BY p.PedidoID`).all(
      // En el orden en que aparecen los "?" en el texto: primero el subquery
      // del monto (está en el SELECT), después el WHERE.
      ...catPedido.params, desdeUtc, hastaUtc, empresaId, ...exParams, ...catPedido.params);
    const sinRetirar = {
      pedidos: sinRetirarFilas.length,
      monto: sinRetirarFilas.reduce((s, r) => s + Number(r.monto || 0), 0),
      numeros: sinRetirarFilas.map((r) => String(r.id).padStart(7, "0")),
    };

    const num = (v) => Number(v || 0);
    return {
      ok: true,
      periodo: { desde, hasta },
      empresa: { id: empresaId, ...nombreEmpresa(empresaId) },
      modo,
      kpis: {
        monto: num(kpi.monto), unidades: num(kpi.unidades), pedidos: num(kpi.pedidos),
        servicios: num(kpi.servicios), insumos: num(kpi.insumos),
        promedioPorPedido: num(kpi.pedidos) ? num(kpi.monto) / num(kpi.pedidos) : 0,
        // Equipamiento prestado que volvió: las unidades ya están en
        // `unidades`, pero su plata NO está en `monto` porque no es consumo.
        equipamiento: num(kpi.equipamiento),
        unidadesEquipamiento: num(kpi.unidadesEquipamiento),
      },
      evolucion: evolucion.map((r) => ({ mes: r.mes, monto: num(r.monto), unidades: num(r.unidades), pedidos: num(r.pedidos) })),
      tendencia: tendencia.map((r) => ({ semana: r.semana, monto: num(r.monto), unidades: num(r.unidades), pedidos: num(r.pedidos) })),
      servicios: servicios.map((r) => ({ ...r, monto: num(r.monto), unidades: num(r.unidades), pedidos: num(r.pedidos), insumos: num(r.insumos) })),
      insumos: insumos.map((r) => ({ ...r, monto: num(r.monto), unidades: num(r.unidades), pedidos: num(r.pedidos), servicios: num(r.servicios) })),
      supervisores: supervisores.map((r) => ({ ...r, monto: num(r.monto), unidades: num(r.unidades), pedidos: num(r.pedidos), servicios: num(r.servicios) })),
      insumosPorServicio,
      devoluciones: {
        total: dev.reduce((a, d) => a + num(d.cantidad), 0),
        aprobadas: num(aprobadas.cantidad),
        pendientes: num(porEstado("pendiente").cantidad),
        rechazadas: num(porEstado("rechazada").cantidad),
        unidades: num(aprobadas.unidades),
        monto: num(aprobadas.monto),
        topInsumos: devTop.map((r) => ({ ...r, cantidad: num(r.cantidad), unidades: num(r.unidades), monto: num(r.monto) })),
        topServicios: devServicios.map((r) => ({ ...r, cantidad: num(r.cantidad), unidades: num(r.unidades) })),
      },
      sinRetirar: { pedidos: num(sinRetirar.pedidos), monto: num(sinRetirar.monto), numeros: sinRetirar.numeros },
    };
  }
}

router.get("/panel", mustBeAdmin, (req, res) => {
  try {
    res.json(construirPanel(req));
  } catch (e) {
    if (e?.status === 400) return res.status(400).json({ error: e.message });
    console.error("[reports] GET /panel error:", e);
    res.status(500).json({ error: "No se pudo construir el informe" });
  }
});

/* ── Exportar el informe a Excel ──────────────────────────────────────
   Un archivo con una hoja por bloque, con los números como números (para
   poder sumarlos y filtrarlos en Excel) y los montos con formato moneda.
   Sale del mismo construirPanel(), así que el Excel y la pantalla siempre
   dicen lo mismo. */
const FMT_PESOS = '"$"#,##0.00';

/** Hoja a partir de una matriz, con anchos y formato de moneda por columna. */
function hoja(filas, { anchos = [], pesos = [] } = {}) {
  const ws = XLSX.utils.aoa_to_sheet(filas);
  if (anchos.length) ws["!cols"] = anchos.map((w) => ({ wch: w }));
  for (let f = 1; f < filas.length; f++) {
    for (const c of pesos) {
      const dir = XLSX.utils.encode_cell({ r: f, c });
      if (ws[dir] && typeof ws[dir].v === "number") ws[dir].z = FMT_PESOS;
    }
  }
  if (filas.length > 1) ws["!autofilter"] = { ref: XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: filas.length - 1, c: filas[0].length - 1 } }) };
  return ws;
}

router.get("/panel/excel", mustBeAdmin, (req, res) => {
  try {
    const d = construirPanel(req);
    const wb = XLSX.utils.book_new();
    const r2 = (n) => Math.round(Number(n || 0) * 100) / 100;

    XLSX.utils.book_append_sheet(wb, hoja([
      [`Informe de pedidos — ${d.empresa.nombre}`],
      [],
      ["Empresa", d.empresa.nombre],
      ["Período", `${d.periodo.desde} a ${d.periodo.hasta}`],
      ["Muestra", d.modo === "uniformes" ? "Uniformes" : "Insumos (sin uniformes)"],
      ["Incluye", "Pedidos ya retirados, netos de devoluciones aprobadas y de lo que quedó pendiente"],
      [],
      ["Total", r2(d.kpis.monto)],
      ["Unidades", d.kpis.unidades],
      ["Pedidos", d.kpis.pedidos],
      ["Promedio por pedido", r2(d.kpis.promedioPorPedido)],
      ["Servicios que pidieron", d.kpis.servicios],
      ["Insumos distintos", d.kpis.insumos],
      [],
      ["Devoluciones aprobadas", d.devoluciones.aprobadas],
      ["Devoluciones a aprobar", d.devoluciones.pendientes],
      ["Devoluciones rechazadas", d.devoluciones.rechazadas],
      ["Unidades devueltas", d.devoluciones.unidades],
      ["Monto devuelto", r2(d.devoluciones.monto)],
      [],
      ["Pedidos sin marcar como retirados (NO entran)", d.sinRetirar.pedidos],
      ["Monto de esos pedidos", r2(d.sinRetirar.monto)],
      ["Cuáles son", (d.sinRetirar.numeros || []).map((n) => `#${n}`).join(", ") || "—"],
    ], { anchos: [44, 26], pesos: [1] }), "Resumen");

    XLSX.utils.book_append_sheet(wb, hoja([
      ["#", "Servicio", "Monto", "Unidades", "Pedidos", "Insumos distintos"],
      ...d.servicios.map((s, i) => [i + 1, s.nombre, r2(s.monto), s.unidades, s.pedidos, s.insumos]),
    ], { anchos: [5, 52, 16, 11, 9, 17], pesos: [2] }), "Servicios");

    XLSX.utils.book_append_sheet(wb, hoja([
      ["#", "Código", "Insumo", "Monto", "Unidades", "Pedidos", "Servicios"],
      ...d.insumos.map((s, i) => [i + 1, s.codigo || "", s.nombre, r2(s.monto), s.unidades, s.pedidos, s.servicios]),
    ], { anchos: [5, 13, 52, 16, 11, 9, 11], pesos: [3] }), "Insumos");

    XLSX.utils.book_append_sheet(wb, hoja([
      ["#", "Quién pidió", "Rol", "Monto", "Unidades", "Pedidos", "Servicios"],
      ...d.supervisores.map((s, i) => [i + 1, s.nombre, s.rol || "", r2(s.monto), s.unidades, s.pedidos, s.servicios]),
    ], { anchos: [5, 34, 16, 16, 11, 9, 11], pesos: [3] }), "Quien pidio");

    // Una fila por servicio + insumo: es la hoja para armar tablas dinámicas.
    const detalle = [["Servicio", "Código", "Insumo", "Unidades", "Monto"]];
    for (const s of d.servicios) {
      for (const it of d.insumosPorServicio[s.id] || []) {
        detalle.push([s.nombre, it.codigo || "", it.nombre, it.unidades, r2(it.monto)]);
      }
    }
    XLSX.utils.book_append_sheet(wb, hoja(detalle, { anchos: [44, 13, 52, 11, 16], pesos: [4] }), "Detalle por servicio");

    XLSX.utils.book_append_sheet(wb, hoja([
      ["Mes", "Monto", "Unidades", "Pedidos"],
      ...d.evolucion.map((m) => [m.mes, r2(m.monto), m.unidades, m.pedidos]),
      [],
      ["Semana (lunes)", "Monto", "Unidades", "Pedidos"],
      ...d.tendencia.map((m) => [m.semana, r2(m.monto), m.unidades, m.pedidos]),
    ], { anchos: [17, 16, 11, 9], pesos: [1] }), "Evolucion");

    XLSX.utils.book_append_sheet(wb, hoja([
      ["Insumos más devueltos"],
      ["Insumo", "Devoluciones", "Unidades", "Monto"],
      ...d.devoluciones.topInsumos.map((x) => [x.nombre || `#${x.id}`, x.cantidad, x.unidades, r2(x.monto)]),
      [],
      ["Servicios que más devolvieron"],
      ["Servicio", "Devoluciones", "Unidades"],
      ...d.devoluciones.topServicios.map((x) => [x.nombre, x.cantidad, x.unidades]),
    ], { anchos: [52, 14, 11, 16], pesos: [3] }), "Devoluciones");

    const buf = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
    const nombre = `informe_${d.empresa.slug}_${d.modo}_${d.periodo.desde}_a_${d.periodo.hasta}.xlsx`;
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="${nombre}"`);
    res.send(buf);
  } catch (e) {
    if (e?.status === 400) return res.status(400).json({ error: e.message });
    console.error("[reports] GET /panel/excel error:", e);
    res.status(500).json({ error: "No se pudo generar el Excel" });
  }
});

export default router;

