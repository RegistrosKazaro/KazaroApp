// server/src/routes/deposito.js
import { Router } from "express";
import { requireAuth } from "../middleware/auth.js";
import {
  db,
  discoverCatalogSchema,
  getEmployeeDisplayName,
  getFutureIncomingForProduct,
  getUserRoles,
  getServiceNameById,
  getUserById,
  getFullOrder,
  applyOrderStockDiscount,
  applyOrderStockDelta,
  snapshotDespacho,
  registrarEntregaPendientes,
  softDeleteOrder,
  listDeletedOrders,
  restoreOrder,
  hardDeleteOrder,
  getProductIdsCategoriasSeparadas,
  audit,
  registrarCambioProducto,
  INICIO_FLUJO_REVISION,
  recomputeFlexxusMatch,
  idsServiciosFueraDeDeposito,
  stockCritico,
} from "../db.js";
import { sendMail } from "../utils/mailer.js";
import { fmtAr, ahoraUtcSql } from "../utils/fechas.js";
import { sinAcentosSql, normalizarBusqueda } from "../utils/busqueda.js";
import * as picking from "../picking.js";
import * as movimientos from "../integrations/flexxusMovimientos.js";
import { corteUtc, ensureTablasCargados, estadosDeCarga, marcarCargado } from "../integrations/flexxusCargados.js";

ensureTablasCargados(db);
import * as ingresos from "../ingresos.js"
import * as inventarios from "../inventarios.js";
import * as proveedores from "../proveedores.js";
import * as facturasCompra from "../facturasCompra.js";
import { ordenPagoPdfBuffer, ordenCompraPdfBuffer } from "../utils/ordenesPdf.js";
import * as ordenesCompra from "../ordenesCompra.js";
import { stockDisponible, pedidosDeInsumo } from "../stockDisponible.js";
import * as marcasUnidades from "../marcasUnidades.js";
import { ensureVentanaRetiro, leerVentana, diasEntre, hoyAr, textoVentana } from "../ventanaRetiro.js";
import { diaAr } from "../utils/fechas.js";

inventarios.ensureInventarios(db);
proveedores.ensureProveedores(db);
try { ensureVentanaRetiro(db); } catch (e) { console.warn("[deposito] ventana de retiro:", e?.message || e); }

/** Días que el pedido estuvo (o lleva) listo: desde el día de retiro indicado
 *  (o el del cierre, en los viejos) hasta que se retiró, o hasta hoy. */
function diasListo(fecha, closedAt, retiroAt) {
  const inicio = fecha || (closedAt ? diaAr(closedAt) : null);
  if (!inicio) return null;
  return diasEntre(inicio, retiroAt ? diaAr(retiroAt) : hoyAr());
}

const router = Router();
console.log("[deposito] Router cargado: Modo Seguro (JS JOIN)");

/* ========================= Empresa ========================= */
function getEmpresaId(req) {
  return req.user?.empresaId ?? 1;
}

/* ========================= Auth ========================= */
function requireDepositoOrAdmin(req, res, next) {
  try {
    if (!req.user?.id) return res.status(401).json({ ok: false, error: "No autenticado" });
    const roles = (req.user.roles || getUserRoles(req.user.id) || []).map(r => String(r).toLowerCase());
    if (!roles.includes("deposito") && !roles.includes("admin")) {
      return res.status(403).json({ ok: false, error: "Sin permiso" });
    }
    return next();
  } catch { return res.status(403).json({ ok: false, error: "Error permisos" }); }
}

const mustWarehouse = [requireAuth, requireDepositoOrAdmin];

/* ========================= Helpers de DB ========================= */
const hasTable = (name) =>
  !!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(name);

function ensureStatusColumn() {
  try {
    const cols = db.prepare("PRAGMA table_info(Pedidos)").all().map(c => c.name.toLowerCase());
    if (!cols.includes("status") && !cols.includes("estado")) {
      db.prepare("ALTER TABLE Pedidos ADD COLUMN Status TEXT DEFAULT 'open'").run();
    }
  } catch (e) { console.warn("[deposito] ensureStatusColumn:", e.message); }
}

function ensureTimestampColumns() {
  try {
    const cols = db.prepare("PRAGMA table_info(Pedidos)").all().map(c => c.name.toLowerCase());
    if (!cols.includes("closedat") && !cols.includes("closed_at")) {
      db.prepare("ALTER TABLE Pedidos ADD COLUMN closedat TEXT DEFAULT NULL").run();
    }
    if (!cols.includes("retiro_at")) {
      db.prepare("ALTER TABLE Pedidos ADD COLUMN retiro_at TEXT DEFAULT NULL").run();
    }
  } catch (e) { console.warn("[deposito] ensureTimestampColumns:", e.message); }
}

// Normaliza keys de columna sin importar mayúsculas
const getVal = (obj, keys) => {
  if (!obj) return null;
  const foundKey = Object.keys(obj).find(k => keys.includes(k.toLowerCase()));
  return foundKey ? obj[foundKey] : null;
};

const pad7 = (v) => String(v ?? "").padStart(7, "0");

/* ========================= Email de pedido listo ========================= */

/** Empresas cuyos usuarios tienen mails ficticios y por eso no reciben avisos. */
const EMPRESAS_SIN_MAIL = new Set([2]);   // Pazar

/**
 * ¿A este empleado se le manda el aviso?
 *
 * En Pazar los mails son de relleno: formato válido, casilla inexistente. Por
 * eso Pazar no recibe. Pero hay excepciones reales —German Marín— y antes no
 * había forma de decirlo: el bloqueo era por empresa entera y se comía también
 * a los que sí tienen casilla.
 *
 * `recibeMail` manda sobre la empresa: 1 = sí, 0 = no, null = lo que
 * corresponda a su empresa.
 */
export function debeRecibirMail({ recibeMail = null, empresaId = null } = {}) {
  if (recibeMail === 1 || recibeMail === true) return true;
  if (recibeMail === 0 || recibeMail === false) return false;
  return !EMPRESAS_SIN_MAIL.has(Number(empresaId));
}
const pesosAr = (n) => new Intl.NumberFormat("es-AR", { style: "currency", currency: "ARS", maximumFractionDigits: 2 }).format(Number(n || 0));
const escHtml = (v) => String(v ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

/**
 * Arma el mail de "listo para retirar". Va en dos partes: lo que se retira en
 * esta entrega y lo que sigue pendiente (si queda algo). Sirve para el pedido y
 * para cuando se libera (todo o parte de) lo que había quedado pendiente.
 * retira / queda: [{ code, name, qty, subtotal? }]
 */
export function armarMailListo({ nro, servicioNombre, empleadoNombre, esPendiente = false, retira = [], queda = [],
  fechaPedido = "—", fechaCierre = "—", cuandoRetirar = null }) {
  const total = retira.reduce((t, it) => t + Number(it.subtotal || 0), 0);
  const titulo = esPendiente ? `Pendiente del pedido #${nro} — Listo para retirar` : `Pedido #${nro} — Listo para retirar`;
  const aviso = esPendiente
    ? "Lo que había quedado pendiente de tu pedido ya está <strong>preparado y listo para retirar</strong> en el depósito."
    : "Tu pedido de insumos ya está <strong>preparado y listo para retirar</strong> en el depósito.";
  const lineasTexto = (l) => l.map((it) => `  [${it.code || "—"}] ${it.name}  ×  ${it.qty}`).join("\n");

  const text = [
    `Hola ${empleadoNombre},`,
    ``,
    esPendiente
      ? `Lo que había quedado pendiente de tu pedido #${nro}${servicioNombre ? ` ("${servicioNombre}")` : ""} ya está listo para retirar en el depósito.`
      : `Tu pedido de insumos #${nro}${servicioNombre ? ` para el servicio "${servicioNombre}"` : ""} ya está preparado y listo para retirar en el depósito.`,
    ...(cuandoRetirar ? [``, `Podés retirarlo desde el ${cuandoRetirar}.`] : []),
    ``,
    `Lo que retirás ahora:`,
    `${"─".repeat(45)}`,
    retira.length ? lineasTexto(retira) : "  (sin detalle disponible)",
    `${"─".repeat(45)}`,
    `Total de lo que retirás: ${pesosAr(total)}`,
    ...(queda.length ? [``, `Quedó pendiente (te avisamos cuando esté listo):`, lineasTexto(queda)] : []),
    ``,
    `Fecha del pedido:   ${fechaPedido}`,
    `Listo para retiro:  ${fechaCierre}`,
    ``,
    `Por favor, acercate al depósito a retirar tus materiales.`,
  ].join("\n");

  const th = (t, right = false) => `<th style="padding:8px 10px;text-align:${right ? "right" : "left"};border-bottom:2px solid #e5e7eb;font-size:12px;text-transform:uppercase;letter-spacing:0.04em;">${t}</th>`;
  const tabla = (l, colorTitulo, tituloTabla) => `
      <h3 style="font-size:14px;font-weight:600;text-transform:uppercase;letter-spacing:0.05em;color:${colorTitulo};margin:0 0 8px;">${tituloTabla}</h3>
      <table style="width:100%;border-collapse:collapse;font-size:14px;margin-bottom:16px;">
        <thead><tr style="background:#f3f4f6;">${th("Código")}${th("Insumo")}${th("Cantidad", true)}</tr></thead>
        <tbody>${l.length ? l.map((it) => `
          <tr>
            <td style="padding:6px 10px;border-bottom:1px solid #e5e7eb;font-family:monospace;font-size:13px;">${escHtml(it.code || "—")}</td>
            <td style="padding:6px 10px;border-bottom:1px solid #e5e7eb;">${escHtml(it.name)}</td>
            <td style="padding:6px 10px;border-bottom:1px solid #e5e7eb;text-align:right;font-variant-numeric:tabular-nums;">${it.qty}</td>
          </tr>`).join("") : `<tr><td colspan="3" style="padding:8px 10px;color:#6b7280;">Sin detalle disponible</td></tr>`}</tbody>
      </table>`;

  const html = `
<!DOCTYPE html>
<html lang="es">
<body style="margin:0;padding:24px;background:#f8fafc;font-family:sans-serif;color:#111827;">
  <div style="max-width:600px;margin:0 auto;background:#ffffff;border-radius:10px;overflow:hidden;border:1px solid #e5e7eb;">
    <div style="background:#1d4ed8;padding:20px 28px;">
      <h1 style="margin:0;font-size:20px;color:#ffffff;font-weight:700;">${titulo}</h1>
      ${servicioNombre ? `<p style="margin:4px 0 0;color:#bfdbfe;font-size:14px;">Servicio: ${escHtml(servicioNombre)}</p>` : ""}
    </div>
    <div style="padding:24px 28px;">
      <p style="margin:0 0 16px;">Hola <strong>${escHtml(empleadoNombre)}</strong>,</p>
      <p style="margin:0 0 20px;background:#eff6ff;border-left:4px solid #2563eb;padding:12px 16px;border-radius:4px;">${aviso}</p>
      ${cuandoRetirar ? `<p style="margin:0 0 20px;background:#ecfdf5;border-left:4px solid #059669;padding:12px 16px;border-radius:4px;font-size:15px;">
        <strong>Cuándo retirarlo:</strong> desde el ${cuandoRetirar}.
      </p>` : ""}
      ${tabla(retira, "#1d4ed8", "Lo que retirás ahora")}
      <p style="font-size:16px;font-weight:700;margin:0 0 20px;">Total de lo que retirás: ${pesosAr(total)}</p>
      ${queda.length ? `${tabla(queda, "#b45309", "Quedó pendiente")}
      <p style="margin:-8px 0 20px;font-size:13px;color:#92400e;">Te vamos a avisar por mail cuando esté listo para retirar.</p>` : ""}
      <table style="font-size:13px;color:#6b7280;border-spacing:0;margin-bottom:24px;">
        <tr><td style="padding:2px 0;">Fecha del pedido:</td><td style="padding:2px 0 2px 16px;color:#374151;">${fechaPedido}</td></tr>
        <tr><td style="padding:2px 0;">Listo para retiro:</td><td style="padding:2px 0 2px 16px;color:#374151;">${fechaCierre}</td></tr>
        ${cuandoRetirar ? `<tr><td style="padding:2px 0;">Retiro:</td><td style="padding:2px 0 2px 16px;color:#374151;">desde el ${cuandoRetirar}</td></tr>` : ""}
      </table>
    </div>
  </div>
</body>
</html>`;

  const asunto = esPendiente ? `PENDIENTE DEL PEDIDO #${nro} LISTO PARA RETIRAR` : `PEDIDO #${nro} LISTO PARA RETIRAR`;
  return { subject: servicioNombre ? `${asunto} — ${servicioNombre}` : asunto, text, html };
}

// Aviso de "listo para retirar": va ÚNICAMENTE al supervisor que hizo el pedido
// (además de la notificación in-app). Sin copias a nadie más.
// Para el pedido, retira/queda salen de sus ítems; para un pendiente, los manda la ruta.
async function notifyOrderReady(orderId, closedAt, ventana = null, { esPendiente = false, retira = null, queda = null } = {}) {
  try {
    const pedido = getFullOrder(Number(orderId));
    if (!pedido) return;

    const empleadoId = pedido.EmpleadoID;
    const empleado = getUserById(empleadoId);
    const supervisorEmail = empleado?.email?.trim();
    if (!supervisorEmail) {
      console.warn(`[deposito] Supervisor ${empleadoId} no tiene email — notificación omitida`);
      return;
    }

    // empresa del pedido (para que el mail salga con la config correcta)
    let empresaId = null;
    try {
      const row = db.prepare("SELECT empresa_id FROM Pedidos WHERE PedidoID = ? LIMIT 1").get(Number(orderId));
      empresaId = row?.empresa_id ?? null;
    } catch {}

    if (!debeRecibirMail({ recibeMail: empleado?.recibe_mail, empresaId })) {
      console.log(`[deposito] ${empleadoId} no recibe avisos por mail — pedido #${pad7(pedido.id)} (se entera por la campana)`);
      return;
    }

    const items = pedido.items || [];
    const mail = armarMailListo({
      nro: pad7(pedido.id),
      servicioNombre: pedido.ServicioID ? getServiceNameById(String(pedido.ServicioID)) || `Servicio ${pedido.ServicioID}` : null,
      empleadoNombre: getEmployeeDisplayName(empleadoId) || empleado?.username || `Empleado ${empleadoId}`,
      esPendiente,
      retira: retira ?? items.filter((it) => Number(it.qty) > 0).map((it) => ({ code: it.code, name: it.name, qty: it.qty, subtotal: it.subtotal })),
      queda: queda ?? items.filter((it) => Number(it.pendiente) > 0).map((it) => ({ code: it.code, name: it.name, qty: it.pendiente })),
      // La base guarda UTC: fmtAr lo pasa a hora de Córdoba.
      fechaPedido: fmtAr(pedido.Fecha) || "—",
      fechaCierre: fmtAr(closedAt) || "—",
      cuandoRetirar: ventana ? textoVentana(ventana) : null,
    });

    // El aviso de "listo para retirar" va ÚNICAMENTE al supervisor que hizo el
    // pedido. exclusive ignora los destinatarios globales (MAIL_TO/CC/BCC), que
    // si no le harían llegar el mail a otras casillas igual.
    await sendMail({
      to: supervisorEmail,
      exclusive: true,
      ...mail,
      entityType: esPendiente ? "pendiente_listo" : "pedido_listo",
      entityId: String(orderId),
      empresaId,
      // Este aviso sale en segundo plano: nadie está esperando la respuesta,
      // así que ante un rechazo pasajero de Gmail conviene insistir. Sin esto
      // se perdieron 28 avisos (una racha de 421 el 11/08 y tres 451 sueltos).
      reintentos: true,
    });

    console.log(`[deposito] Notificación enviada a ${supervisorEmail} — pedido #${pad7(pedido.id)}${esPendiente ? " (pendiente)" : ""}`);
  } catch (e) {
    console.warn("[deposito] notifyOrderReady error:", e?.message || e);
  }
}

/* ========================= Rutas ========================= */

// LISTAR PEDIDOS — filtrados por empresa, con empleado, servicio, items, timestamps
router.get("/orders", mustWarehouse, (req, res) => {
  try {
    ensureStatusColumn();
    ensureTimestampColumns();
    if (!hasTable("Pedidos")) return res.json([]);

    const empresaId = getEmpresaId(req);

    const cols = db.prepare("PRAGMA table_info(Pedidos)").all();
    const colNames = cols.map(c => c.name.toLowerCase());

    const hasEmpresaCol = colNames.includes("empresa_id");
    const hasDeletedCol = colNames.includes("deleted_at");
    let empresaWhere = hasEmpresaCol ? `WHERE empresa_id = ${Number(empresaId)}` : "";
    if (hasDeletedCol) empresaWhere += `${empresaWhere ? " AND" : "WHERE"} deleted_at IS NULL`;

    // Por defecto se traen los últimos 100 pedidos: es lo que se trabaja en el
    // día a día y mantiene la lista liviana. Pero si se BUSCA (texto o fechas)
    // se busca en todo el historial; antes un pedido retirado el mes pasado
    // quedaba fuera de esos 100 y el buscador no lo encontraba nunca.
    const q = String(req.query.q || "").trim();
    const esDia = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || "")) ? String(v) : "");
    const desde = esDia(req.query.desde);
    const hasta = esDia(req.query.hasta);
    const buscando = !!q || !!desde || !!hasta;

    let rawOrders;
    // Pedidos traídos sólo por su tarjeta de pendiente: el original no se
    // muestra, para que la lista quede igual que siempre.
    const soloPorPendiente = new Set();
    if (!buscando) {
      rawOrders = db
        .prepare(`SELECT rowid AS __rowid, * FROM Pedidos ${empresaWhere} ORDER BY Fecha DESC LIMIT 100`)
        .all();

      // Todo lo que todavía espera una acción del depósito entra SIEMPRE,
      // aunque tenga semanas. Con sólo "los últimos 100", un pedido listo para
      // retirar se caía de la lista a los pocos días, nadie lo marcaba como
      // retirado y nunca entraba en los informes (en sept. 2026 había 9 así,
      // más 14 esperando en "Por confirmar" desde agosto).
      //
      // Se excluyen los pedidos del flujo viejo: hasta el 31/07/2026 el pedido
      // se contabilizaba al crearse, así que muchos quedaron "abiertos" para
      // siempre aunque ya están contados como entregados. No son trabajo
      // pendiente y mostrarlos llenaría la lista con cientos de pedidos.
      const conj = empresaWhere ? "AND" : "WHERE";
      const yaTraidos = new Set(rawOrders.map((r) => r.__rowid));
      const accionables = db.prepare(`
        SELECT rowid AS __rowid, * FROM Pedidos ${empresaWhere}
          ${conj} (
            LOWER(COALESCE(Status,'')) IN ('revision_deposito','open','preparing')
            OR (LOWER(COALESCE(Status,'')) = 'closed' AND TRIM(COALESCE(retiro_at,'')) = '')
          )
          AND NOT (
            TRIM(COALESCE(contabilizado_at,'')) <> ''
            AND REPLACE(SUBSTR(Fecha,1,19),'T',' ') < @corte
          )
      `).all({ corte: INICIO_FLUJO_REVISION });
      for (const r of accionables) {
        if (yaTraidos.has(r.__rowid)) continue;
        rawOrders.push(r);
        yaTraidos.add(r.__rowid);
      }
      // Lo que quedó pendiente de entregar puede esperar semanas a que entre
      // stock: su tarjeta no puede desaparecer sólo porque el pedido original
      // quedó fuera de los últimos 100.
      if (colNames.includes("pendiente_status")) {
        const ya = new Set(rawOrders.map((r) => r.__rowid));
        const conPendiente = db.prepare(`
          SELECT rowid AS __rowid, * FROM Pedidos ${empresaWhere}
            ${empresaWhere ? "AND" : "WHERE"} TRIM(COALESCE(pendiente_status,'')) <> ''
            AND TRIM(COALESCE(pendiente_retiro_at,'')) = ''
        `).all();
        for (const r of conPendiente) {
          if (ya.has(r.__rowid)) continue;
          rawOrders.push(r);
          soloPorPendiente.add(String(r.PedidoID ?? r.__rowid));
        }
      }
    } else {
      const cond = [];
      const params = {};
      const FECHA = `REPLACE(SUBSTR(p.Fecha,1,19),'T',' ')`;
      // Las fechas se filtran con un día de margen: el recorte exacto por día
      // argentino lo hace la pantalla, esto sólo evita perder alguno por el
      // corrimiento de UTC.
      const corrido = (dia, dias) => {
        const d = new Date(`${dia}T00:00:00Z`);
        d.setUTCDate(d.getUTCDate() + dias);
        return `${d.toISOString().slice(0, 10)} 00:00:00`;
      };
      if (desde) { cond.push(`${FECHA} >= @desde`); params.desde = corrido(desde, -1); }
      if (hasta) { cond.push(`${FECHA} < @hasta`);  params.hasta = corrido(hasta, 2); }

      if (q) {
        params.q = `%${normalizarBusqueda(q)}%`;
        const campos = [
          sinAcentosSql("s.ServicioNombre"),
          sinAcentosSql("e.Nombre"),
          sinAcentosSql("e.Apellido"),
          sinAcentosSql("e.Nombre || ' ' || e.Apellido"),
          sinAcentosSql("e.Apellido || ' ' || e.Nombre"),
          sinAcentosSql("e.username"),
          sinAcentosSql("p.Rol"),
        ].map((c) => `${c} LIKE @q`);
        // Número de pedido: sirve "808", "0000808" y "#0000808".
        const soloDigitos = q.replace(/[^\d]/g, "");
        if (soloDigitos) {
          params.qNum = `%${soloDigitos.replace(/^0+/, "") || "0"}%`;
          params.qNumPad = `%${soloDigitos}%`;
          campos.push(`CAST(p.PedidoID AS TEXT) LIKE @qNum`);
          campos.push(`printf('%07d', p.PedidoID) LIKE @qNumPad`);
        }
        // Insumos del pedido (nombre o código)
        campos.push(`EXISTS (SELECT 1 FROM PedidoItems i WHERE i.PedidoID = p.PedidoID
          AND (${sinAcentosSql("i.Nombre")} LIKE @q OR ${sinAcentosSql("i.Codigo")} LIKE @q))`);
        cond.push(`(${campos.join(" OR ")})`);
      }

      const base = [];
      if (hasEmpresaCol) base.push(`p.empresa_id = ${Number(empresaId)}`);
      if (hasDeletedCol) base.push("p.deleted_at IS NULL");
      const where = [...base, ...cond];
      rawOrders = db.prepare(`
        SELECT p.rowid AS __rowid, p.*
        FROM Pedidos p
        LEFT JOIN Servicios s ON s.ServiciosID = p.ServicioID
        LEFT JOIN Empleados e ON e.EmpleadosID = p.EmpleadoID
        ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
        ORDER BY p.Fecha DESC
        LIMIT 300
      `).all(params);
    }

    let employees = [];
    if (hasTable("Empleados")) {
      const empCols = db.prepare("PRAGMA table_info(Empleados)").all().map(c => c.name.toLowerCase());
      const empEmpresaFilter = empCols.includes("empresa_id")
        ? `WHERE empresa_id = ${Number(empresaId)}`
        : "";
      employees = db.prepare(`SELECT * FROM Empleados ${empEmpresaFilter}`).all();
    }

    // Items de todos los pedidos en una sola query
    let itemsMap = {};
    if (hasTable("PedidoItems") && rawOrders.length > 0) {
      try {
        const rowIds = rawOrders.map(r => r.__rowid).filter(Boolean);
        if (rowIds.length > 0) {
          const itemCols = db.prepare("PRAGMA table_info(PedidoItems)").all().map(c => c.name.toLowerCase());
          const hasCodigo = itemCols.includes("codigo");
          const placeholders = rowIds.map(() => "?").join(",");
          const itemSql = `
            SELECT PedidoID,
                   ProductoID AS productoId,
                   Nombre    AS nombre,
                   ${hasCodigo ? "Codigo AS codigo," : "NULL AS codigo,"}
                   Cantidad  AS cantidad,
                   COALESCE(cantidad_pendiente,0) AS pendiente,
                   COALESCE(pendiente_listo,0) AS listo,
                   Precio    AS precio,
                   Subtotal  AS subtotal
            FROM PedidoItems
            WHERE PedidoID IN (${placeholders})
            ORDER BY PedidoID, PedidoItemID
          `;
          const allItems = db.prepare(itemSql).all(...rowIds);
          for (const item of allItems) {
            const pid = String(item.PedidoID);
            if (!itemsMap[pid]) itemsMap[pid] = [];
            const cantidad = Number(item.cantidad || 0);
            const pendiente = Number(item.pendiente || 0);
            itemsMap[pid].push({
              productId: Number(item.productoId) || null,
              nombre: item.nombre || "—",
              codigo: item.codigo || "",
              cantidad,
              // Cuánto de esta línea todavía no salió, y cuánto sí se entrega.
              pendiente,
              entregado: Math.max(0, cantidad - pendiente),
              listo: Math.min(pendiente, Number(item.listo || 0)),
              precio: Number(item.precio || 0),
              subtotal: Number(item.subtotal || 0),
            });
          }
        }
      } catch (e) {
        console.warn("[deposito] items fetch error:", e.message);
      }
    }

    // Para separar en pantalla los pedidos de uniformes de los de insumos.
    const idsUniformes = getProductIdsCategoriasSeparadas();

    // Quién está preparando cada pedido y si ya terminó. Sin esto el jefe no
    // veía, desde Pedidos, que un pedido estaba a medio preparar, y podía
    // cerrarlo: se cobraba lo pedido, no lo que de verdad se juntó.
    const nombrePreparador = new Map(
      picking.listarPreparadores(db, getEmpresaId(req)).map((p) => [p.id, p.nombre])
    );
    const preparacionDe = (row) => {
      const prepId = Number(row.preparador_id);
      if (!prepId) return null;
      const a = picking.avance(db, row.PedidoID);
      return {
        preparador: nombrePreparador.get(prepId) || "otra persona",
        terminada: !!row.preparacion_terminada_at,
        preparadas: a.unidadesPreparadas,
        pedidas: a.unidadesPedidas,
      };
    };

    // Río Cuarto y Maralim no salen del depósito central: sus pedidos no se mezclan acá.
    const fuera = idsServiciosFueraDeDeposito(getEmpresaId(req));
    rawOrders = rawOrders.filter((r) => !fuera.has(Number(r.ServicioID)));

    const cleanRows = rawOrders.map(row => {
      const id =
        getVal(row, ["pedidoid", "id", "idpedido", "pedido_id"]) ??
        row.__rowid ??
        null;

      const empId = getVal(row, ["empleadoid", "empleado", "empleado_id"]);
      let empNombre = "";
      try { if (empId != null) empNombre = getEmployeeDisplayName(empId) || ""; } catch { }
      if (!empNombre) empNombre = empId ? `Empleado ${empId}` : "Desconocido";

      const servicioId = getVal(row, ["servicioid", "servicio_id"]);
      let servicioNombre = "";
      try { if (servicioId != null) servicioNombre = getServiceNameById(String(servicioId)) || ""; } catch { }

      const status  = String(getVal(row, ["status"]) || "").toLowerCase();
      const estado  = String(getVal(row, ["estado"]) || "").toLowerCase();
      const isClosedVal = getVal(row, ["isclosed", "cerrado", "is_closed"]);
      let finalStatus = "open";
      const isClosed    = isClosedVal == 1 || status === "closed" || estado === "cerrado";
      const isPreparing = status.includes("prepar") || estado.includes("prepar");
      const isRevision  = status === "revision_deposito";
      if (isRevision) finalStatus = "revision_deposito";
      else if (isClosed) finalStatus = "closed";
      else if (isPreparing) finalStatus = "preparing";

      let remitoNumero = null;
      for (const c of colNames.filter(c => c.includes("remito"))) {
        const v = row[c];
        if (v != null && String(v).trim() !== "") { remitoNumero = v; break; }
      }

      // Si el pedido se despachó incompleto, esta tarjeta muestra SOLO lo que
      // sale: lo pendiente vive en su propia tarjeta y no se repite acá. Un
      // insumo del que no sale nada directamente no aparece.
      const todosLosItems = itemsMap[String(id)] || [];
      // Sólo se recorta el detalle si el pedido efectivamente se despachó. Si
      // volvió atrás (abierto o en preparación), se muestra entero: lo pendiente
      // vuelve a ser parte del pedido y se edita ahí.
      const seDespacho = finalStatus === "closed"
        || !!(getVal(row, ["retiro_at"]) && String(getVal(row, ["retiro_at"])).trim());
      // Con pendientes, la tarjeta del pedido muestra SOLO lo que salió. Se
      // mira también si hay unidades pendientes y no sólo el estado: si el
      // depósito las marcó corrigiendo un pedido ya despachado, el estado
      // puede faltar y la tarjeta mostraría de más.
      const pendienteActivo = seDespacho
        && (!!String(row.pendiente_status || "").trim() || todosLosItems.some((i) => i.pendiente > 0));
      const itemsEntrega = pendienteActivo
        ? todosLosItems
          .filter((i) => i.entregado > 0)
          .map((i) => ({ ...i, cantidad: i.entregado, subtotal: i.precio * i.entregado }))
        : todosLosItems;

      return {
        id,
        displayId: pad7(id ?? ""),
        empleadoId: empId,
        empleadoNombre: empNombre,
        rol: getVal(row, ["rol", "role"]),
        servicioId,
        servicioNombre,
        fecha: getVal(row, ["fecha", "created_at"]),
        closedAt: getVal(row, ["closedat", "closed_at"]),
        retiroAt: getVal(row, ["retiro_at"]),
        retiroFecha: row.retiro_fecha || null,
        retiroDesde: row.retiro_hora_desde || null,
        retiroHasta: row.retiro_hora_hasta || null,
        diasListo: finalStatus === "closed"
          ? diasListo(row.retiro_fecha, getVal(row, ["closedat", "closed_at"]), getVal(row, ["retiro_at"])) : null,
        // Con pendientes, el total de la tarjeta es el de lo que se entrega:
        // así las dos tarjetas suman el pedido y no se duplica nada.
        total: pendienteActivo
          ? itemsEntrega.reduce((s, i) => s + i.subtotal, 0)
          : getVal(row, ["total", "amount"]),
        totalPedido: getVal(row, ["total", "amount"]),
        status: finalStatus,
        isClosed,
        remito: remitoNumero,
        remitoDisplay: remitoNumero ? String(remitoNumero) : "-",
        // Con que traiga un uniforme ya va a Uniformes: es la misma regla que
        // decide a quién se manda el mail. En toda la historia hubo un solo
        // pedido mezclado. La tarjeta del pendiente hereda el tipo del pedido.
        tipo: todosLosItems.some((i) => idsUniformes.has(Number(i.productId))) ? "uniformes" : "insumos",
        items: itemsEntrega,
        // El editor necesita el pedido completo, aunque en pantalla se muestre
        // sólo la parte que se entrega.
        itemsTodos: todosLosItems,
        preparacion: preparacionDe(row),
      };
    });

    // ── Tarjetas de PENDIENTES ──────────────────────────────────────────────
    // Cuando un pedido se despacha incompleto, lo que quedó recorre las solapas
    // por su cuenta, como una tarjeta más. No es un pedido nuevo: conserva el
    // número y el remito del original, y al entregarse se suma a ese mismo
    // pedido. Es interno del depósito: el supervisor no lo ve aparte.
    const pendientesRows = [];
    for (const row of rawOrders) {
      let estadoPend = String(row.pendiente_status || "").toLowerCase();

      // La tarjeta de pendiente sólo tiene sentido si el pedido YA se despachó.
      // Si el pedido volvió atrás (está abierto o en preparación), lo pendiente
      // es parte de él y se edita ahí: mostrar las dos daría un duplicado.
      const estadoPedido = String(getVal(row, ["status"]) || "").toLowerCase();
      const yaSeDespacho = estadoPedido === "closed"
        || !!(row.retiro_at && String(row.retiro_at).trim());
      if (!yaSeDespacho) continue;
      const id = getVal(row, ["pedidoid", "id", "idpedido", "pedido_id"]) ?? row.__rowid;
      const items = (itemsMap[String(id)] || []).filter((i) => i.pendiente > 0);
      if (!items.length) continue;

      // Red de seguridad: un pedido despachado con unidades pendientes SIEMPRE
      // tiene que mostrar su tarjeta, aunque le falte el estado. Pasaba con los
      // pendientes marcados al corregir un pedido ya despachado: quedaban
      // guardados pero sin tarjeta, y nadie los veía para entregarlos.
      if (!estadoPend) estadoPend = "open";

      const base = cleanRows.find((c) => String(c.id) === String(id));
      // Listo para retirar con una parte liberada: la tarjeta muestra sólo lo que sale.
      const parcial = estadoPend === "closed" && items.some((i) => i.listo > 0);
      const sale = (i) => (parcial ? i.listo : i.pendiente);
      const visibles = items.filter((i) => sale(i) > 0).map((i) => ({ ...i, cantidad: sale(i), subtotal: i.precio * sale(i) }));
      pendientesRows.push({
        ...base,
        // Clave propia: la tarjeta convive con el pedido original en la lista.
        key: `${id}-pendiente`,
        esPendiente: true,
        pedidoOrigenId: id,
        // Se muestran las unidades que faltan entregar, no las originales.
        items: visibles,
        itemsTodos: visibles,
        total: visibles.reduce((s, i) => s + i.subtotal, 0),
        // Lo que sigue pendiente para otra entrega (vuelve a "Pendientes" al retirar esto).
        quedaDespues: parcial ? items.reduce((s, i) => s + (i.pendiente - i.listo), 0) : 0,
        status: estadoPend === "closed" ? "closed" : (estadoPend === "preparing" ? "preparing" : "open"),
        closedAt: row.pendiente_closedat || null,
        retiroAt: row.pendiente_retiro_at || null,
        retiroFecha: row.pendiente_retiro_fecha || null,
        retiroDesde: row.pendiente_retiro_hora_desde || null,
        retiroHasta: row.pendiente_retiro_hora_hasta || null,
        diasListo: estadoPend === "closed"
          ? diasListo(row.pendiente_retiro_fecha, row.pendiente_closedat, row.pendiente_retiro_at) : null,
        isClosed: estadoPend === "closed",
      });
    }

    const statusParam = String(req.query.status || "open").toLowerCase();
    const todas = [...cleanRows.map((o) => ({ ...o, key: String(o.id) })), ...pendientesRows];
    const filtered = todas.filter(o => {
      // El pedido original, una vez despachado, no vuelve a aparecer por sus
      // pendientes: para eso está la tarjeta aparte.
      if (o.esPendiente) {
        if (statusParam === "revision_deposito") return false;
        if (statusParam === "retirado") return o.status === "closed" && !!o.retiroAt;
        if (statusParam === "closed") return o.status === "closed" && !o.retiroAt;
        return o.status === statusParam;
      }
      if (soloPorPendiente.has(String(o.id))) return false;
      if (statusParam === "revision_deposito") return o.status === "revision_deposito";
      if (statusParam === "preparing") return o.status === "preparing";
      if (statusParam === "closed")    return o.status === "closed" && !o.retiroAt;
      if (statusParam === "retirado")  return o.status === "closed" && !!o.retiroAt;
      // "open" (Pendientes) NO debe incluir los que están en revisión.
      return o.status === "open";
    });

    res.json(filtered);
  } catch (e) {
    console.error("[deposito] Error listing orders:", e);
    res.json([]);
  }
});

/* ===================== Control de despachos =====================
   Salidas del depósito para cruzar contra Flexxus. Se toman los pedidos desde
   que se marcan LISTOS PARA RETIRAR: ese es el momento en que se genera el
   movimiento en el ERP, así que es la fecha que tiene que coincidir.
   Las cantidades salen de v_pedido_items_neto, o sea netas de devoluciones
   aprobadas. Por ahora la comparación con Flexxus se hace a mano, con el CSV.
================================================================== */
/**
 * Red de seguridad: si algún pedido ya despachado quedó sin foto (por ejemplo
 * porque se cerró con una versión anterior), se le genera al vuelo. Así no puede
 * pasar que un pedido marcado listo para retirar no aparezca en el control.
 */
function repararFotosFaltantes(empresaId) {
  try {
    const faltan = db.prepare(`
      SELECT p.PedidoID AS id,
             COALESCE(NULLIF(TRIM(p.closedat),''), NULLIF(TRIM(p.retiro_at),''), p.Fecha) AS fecha
      FROM Pedidos p
      WHERE p.deleted_at IS NULL AND p.empresa_id = ?
        AND (
          (p.closedat IS NOT NULL AND TRIM(p.closedat) <> '')
          OR (p.retiro_at IS NOT NULL AND TRIM(p.retiro_at) <> '')
          OR LOWER(COALESCE(p.Status,'')) IN ('closed','retirado')
        )
        AND NOT EXISTS (SELECT 1 FROM pedido_despacho d WHERE d.pedido_id = p.PedidoID)
    `).all(Number(empresaId));
    for (const f of faltan) {
      try { snapshotDespacho(f.id, f.fecha); } catch { /* sigue con los demás */ }
    }
    if (faltan.length) console.log(`[deposito] Foto de despacho generada al vuelo para ${faltan.length} pedidos`);
  } catch (e) {
    console.warn("[deposito] repararFotosFaltantes:", e?.message || e);
  }
}

/* ======================= Trazabilidad =======================
   La vida completa de cada pedido: qué pidió el supervisor, qué ajustó el
   depósito, qué salió, qué quedó pendiente y qué se devolvió. La unidad es el
   PEDIDO — rastrear un pedido es mucho más directo que perseguir un insumo
   entre cientos.
============================================================== */
router.get("/trazabilidad", mustWarehouse, (req, res) => {
  try {
    const empresaId = getEmpresaId(req);
    const dia = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || "").trim()) ? String(v).trim() : null);
    const desde = dia(req.query.desde);
    const hasta = dia(req.query.hasta);
    // Uniformes tienen otra lógica, igual que en los informes: van aparte.
    const modo = String(req.query.modo || "insumos").toLowerCase() === "uniformes" ? "uniformes" : "insumos";
    const soloDif = String(req.query.soloDiferencias ?? "1") !== "0";

    // El período se mide por la fecha del pedido (que es lo que se rastrea).
    const cond = ["p.empresa_id = @empresaId", "p.deleted_at IS NULL"];
    const params = { empresaId };
    if (desde) { cond.push("p.Fecha >= @desdeUtc"); params.desdeUtc = `${desde} 03:00:00`; }
    if (hasta) {
      const d = new Date(`${hasta}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + 1);
      cond.push("p.Fecha < @hastaUtc"); params.hastaUtc = `${d.toISOString().slice(0, 10)} 03:00:00`;
    }

    const pedidos = db.prepare(`
      SELECT p.PedidoID AS id, p.EmpleadoID AS empleadoId, p.ServicioID AS servicioId,
             p.Rol AS rol, p.Fecha AS fecha, p.Status AS status, p.Nota AS nota,
             p.closedat AS closedAt, p.retiro_at AS retiroAt,
             p.pendiente_status AS pendienteStatus, p.pendiente_retiro_at AS pendienteRetiroAt
      FROM Pedidos p
      WHERE ${cond.join(" AND ")}
      ORDER BY p.Fecha DESC
      LIMIT 500
    `).all(params);
    if (!pedidos.length) return res.json({ ok: true, pedidos: [], totales: vacio() });

    const ids = pedidos.map((p) => p.id);
    const ph = ids.map(() => "?").join(",");

    // Categorías separadas (Uniformes), para dejarlas de un lado o del otro.
    const idsSeparados = getProductIdsCategoriasSeparadas();

    const items = db.prepare(`
      SELECT i.PedidoID AS pedidoId, i.ProductoID AS productId,
             MAX(i.Nombre) AS nombre, MAX(i.Codigo) AS codigo, MAX(i.Precio) AS precio,
             COALESCE(SUM(i.cantidad_original), SUM(i.Cantidad)) AS pidio,
             COALESCE(SUM(i.Cantidad),0) AS cantidad,
             COALESCE(SUM(i.cantidad_pendiente),0) AS pendiente,
             COALESCE(MAX(d.devuelto),0) AS devuelto,
             COALESCE(MAX(r.prestado),0) AS volvio
      FROM PedidoItems i
      LEFT JOIN v_devoluciones_aprobadas d
        ON d.pedido_id = i.PedidoID AND d.producto_id = i.ProductoID
      LEFT JOIN v_equipamiento_prestado r
        ON r.pedido_id = i.PedidoID AND r.producto_id = i.ProductoID
      WHERE i.PedidoID IN (${ph})
      GROUP BY i.PedidoID, i.ProductoID
    `).all(...ids);

    const porPedido = new Map();
    for (const it of items) {
      const esSeparado = idsSeparados.has(Number(it.productId));
      if (modo === "uniformes" ? !esSeparado : esSeparado) continue;

      const pidio = Number(it.pidio || 0);
      const cantidad = Number(it.cantidad || 0);
      const pendiente = Number(it.pendiente || 0);
      const devuelto = Number(it.devuelto || 0);
      const entregado = Math.max(0, cantidad - pendiente);
      // "Va y vuelve" (tachos, palas): volvió al stock pero no es devolución de consumo.
      // Antes no se mostraba y el neto lo daba como si se hubiera quedado en el servicio.
      const volvio = Math.min(Number(it.volvio || 0), Math.max(0, entregado - devuelto));
      const neto = Math.max(0, entregado - devuelto - volvio);

      if (!porPedido.has(it.pedidoId)) porPedido.set(it.pedidoId, []);
      porPedido.get(it.pedidoId).push({
        productId: Number(it.productId),
        codigo: it.codigo || "", nombre: it.nombre || "—",
        precio: Number(it.precio || 0),
        pidio, entregado, pendiente, devuelto, volvio, neto,
        // El depósito cambió la cantidad respecto de lo pedido.
        ajustado: cantidad !== pidio,
        agregado: pidio === 0,
      });
    }

    const fmt = (v) => (v ? fmtAr(v) : null);
    const salida = [];
    for (const p of pedidos) {
      const its = porPedido.get(p.id) || [];
      if (!its.length) continue;

      const tienePendiente = its.some((i) => i.pendiente > 0);
      const tieneDevolucion = its.some((i) => i.devuelto > 0 || i.volvio > 0);
      const tieneAjuste = its.some((i) => i.ajustado);
      const hayDiferencia = tienePendiente || tieneDevolucion || tieneAjuste;
      if (soloDif && !hayDiferencia) continue;

      const retirado = !!(p.retiroAt && String(p.retiroAt).trim());
      salida.push({
        id: p.id, numero: pad7(p.id),
        servicio: p.servicioId ? (getServiceNameById(p.servicioId) || `Servicio ${p.servicioId}`) : null,
        solicitante: p.empleadoId ? (getEmployeeDisplayName(p.empleadoId) || null) : null,
        rol: p.rol || null,
        nota: p.nota || null,
        // La línea de tiempo del pedido.
        pedidoAr: fmt(p.fecha),
        listoAr: fmt(p.closedAt),
        retiradoAr: fmt(p.retiroAt),
        pendienteEntregadoAr: fmt(p.pendienteRetiroAt),
        estado: retirado ? "retirado"
          : (String(p.status || "").toLowerCase() === "closed" ? "listo" : String(p.status || "abierto").toLowerCase()),
        tienePendiente, tieneDevolucion, tieneAjuste,
        items: its,
        totales: {
          pidio: its.reduce((s, i) => s + i.pidio, 0),
          entregado: its.reduce((s, i) => s + i.entregado, 0),
          pendiente: its.reduce((s, i) => s + i.pendiente, 0),
          devuelto: its.reduce((s, i) => s + i.devuelto, 0),
          volvio: its.reduce((s, i) => s + i.volvio, 0),
          neto: its.reduce((s, i) => s + i.neto, 0),
          monto: its.reduce((s, i) => s + i.neto * i.precio, 0),
        },
      });
    }

    res.json({
      ok: true,
      pedidos: salida,
      totales: {
        pedidos: salida.length,
        conPendiente: salida.filter((p) => p.tienePendiente).length,
        conDevolucion: salida.filter((p) => p.tieneDevolucion).length,
        conAjuste: salida.filter((p) => p.tieneAjuste).length,
        pidio: salida.reduce((s, p) => s + p.totales.pidio, 0),
        entregado: salida.reduce((s, p) => s + p.totales.entregado, 0),
        pendiente: salida.reduce((s, p) => s + p.totales.pendiente, 0),
        devuelto: salida.reduce((s, p) => s + p.totales.devuelto, 0),
        volvio: salida.reduce((s, p) => s + p.totales.volvio, 0),
      },
    });
  } catch (e) {
    console.error("[deposito/trazabilidad]", e.message);
    res.status(500).json({ error: "No se pudo armar la trazabilidad" });
  }

  function vacio() {
    return { pedidos: 0, conPendiente: 0, conDevolucion: 0, conAjuste: 0, pidio: 0, entregado: 0, pendiente: 0, devuelto: 0 };
  }
});

/* ===================== Borrar un pedido =====================
   Para cuando se cargó algo por duplicado o por error. Es borrado suave: el
   pedido queda en la base y se puede recuperar, pero deja de contar en
   informes, pedidos y control de despachos. Si ya había descontado stock, se
   devuelve. Sólo admin: no es una operación del día a día del depósito.
============================================================= */
// El panel de depósito ya exige rol deposito o admin (mustWarehouse). Borrar,
// restaurar y vaciar la papelera son parte del trabajo del encargado: es él
// quien detecta los duplicados. El borrado suave es recuperable, y el
// definitivo pide doble confirmación.

/** Papelera: pedidos borrados, todavía recuperables. */
router.get("/papelera", mustWarehouse, (req, res) => {
  try {
    const r = listDeletedOrders(getEmpresaId(req));
    if (!r.ok) return res.status(500).json({ error: r.error });
    const pedidos = r.pedidos.map((p) => ({
      ...p,
      numero: pad7(p.id),
      servicio: p.servicioId ? (getServiceNameById(p.servicioId) || `Servicio ${p.servicioId}`) : null,
      solicitante: p.empleadoId ? (getEmployeeDisplayName(p.empleadoId) || null) : null,
      fechaAr: p.fecha ? fmtAr(p.fecha) : null,
      borradoAr: p.borradoAt ? fmtAr(p.borradoAt) : null,
      // Avisa que al restaurarlo se le va a volver a descontar el stock.
      habiaDescontado: !!(p.contabilizadoAt && String(p.contabilizadoAt).trim()),
    }));
    res.json({ ok: true, pedidos, total: pedidos.length });
  } catch (e) {
    console.error("[deposito/papelera]", e.message);
    res.status(500).json({ error: "No se pudo leer la papelera" });
  }
});

/** Saca un pedido de la papelera. */
router.post("/orders/:id/restaurar", mustWarehouse, (req, res) => {
  try {
    const r = restoreOrder(Number(req.params.id), getEmpresaId(req));
    if (!r.ok) return res.status(r.error === "Pedido no encontrado" ? 404 : 400).json({ error: r.error });
    console.log(`[deposito] Pedido #${pad7(req.params.id)} restaurado por ${req.user?.username || req.user?.id}`);
    res.json({ ok: true, stockDescontado: r.stockDescontado, descubierto: r.descubierto });
  } catch (e) {
    console.error("[deposito/restaurar]", e.message);
    res.status(500).json({ error: "No se pudo restaurar el pedido" });
  }
});

/** Borrado DEFINITIVO, para liberar espacio. No se recupera. */
router.delete("/orders/:id/definitivo", mustWarehouse, (req, res) => {
  try {
    const r = hardDeleteOrder(Number(req.params.id), getEmpresaId(req));
    if (!r.ok) return res.status(r.error === "Pedido no encontrado" ? 404 : 400).json({ error: r.error });
    console.log(`[deposito] Pedido #${pad7(req.params.id)} BORRADO DEFINITIVAMENTE por ${req.user?.username || req.user?.id}`,
      r.borradas);
    res.json({ ok: true, borradas: r.borradas });
  } catch (e) {
    console.error("[deposito/definitivo]", e.message);
    res.status(500).json({ error: "No se pudo borrar definitivamente" });
  }
});

router.delete("/orders/:id", mustWarehouse, (req, res) => {
  try {
    const r = softDeleteOrder(Number(req.params.id), getEmpresaId(req),
      req.user?.username || req.user?.email || req.user?.id);
    if (!r.ok) return res.status(r.error === "Pedido no encontrado" ? 404 : 400).json({ error: r.error });
    console.log(`[deposito] Pedido #${pad7(req.params.id)} borrado por ${req.user?.username || req.user?.id}` +
      (r.stockDevuelto ? ` — se devolvieron ${r.stockDevuelto} unidades al stock` : ""));
    res.json({ ok: true, stockDevuelto: r.stockDevuelto, habiaDescontado: r.habiaDescontado });
  } catch (e) {
    console.error("[deposito/delete]", e.message);
    res.status(500).json({ error: "No se pudo borrar el pedido" });
  }
});

/* ============ Recorrido de la parte pendiente ============
   Lo que quedó pendiente avanza por las mismas etapas que un pedido, pero sin
   ser un pedido nuevo: es el mismo, con el mismo remito. Al marcarlo listo para
   retirar queda el movimiento para la conciliación; al retirarlo se descuenta
   el stock y recién ahí suma en los informes.
=========================================================== */
/* Corregir lo que quedó pendiente, insumo por insumo.

   A veces no se puede cumplir con todo lo que quedó debiendo: llega menos, o se
   acuerda entregar una cantidad distinta. Acá se bajan esas cantidades sin
   tocar lo que YA se entregó, que es lo que mueve stock e informes.

   Sólo se puede bajar: subir el pendiente sería entregar de menos algo que ya
   salió, y eso se corrige editando el pedido. Bajar a 0 es lo mismo que borrar
   ese pendiente. */
router.put("/orders/:id/pendiente/cantidades", mustWarehouse, (req, res) => {
  try {
    const id = Number(req.params.id);
    const empresaId = getEmpresaId(req);

    const ped = db.prepare(`SELECT PedidoID, empresa_id, pendiente_status FROM Pedidos WHERE PedidoID = ?`).get(id);
    if (!ped) return res.status(404).json({ error: "Pedido no encontrado" });
    if (ped.empresa_id != null && Number(ped.empresa_id) !== Number(empresaId)) {
      return res.status(404).json({ error: "Pedido no encontrado" });
    }
    // Igual que al borrar: si ya está listo para retirar, el movimiento quedó
    // registrado en Control de despachos y no se puede cambiar por acá.
    if (String(ped.pendiente_status || "").toLowerCase() === "closed") {
      return res.status(409).json({
        error: "Este pendiente ya está listo para retirar y quedó registrado en Control de despachos. Volvelo a 'pendiente' para corregirlo.",
      });
    }

    const pedidos = Array.isArray(req.body?.items) ? req.body.items : [];
    if (!pedidos.length) return res.status(400).json({ error: "No hay cambios para guardar" });

    const lineas = db.prepare(
      `SELECT PedidoItemID AS rid, ProductoID AS pid, Nombre AS nombre, Precio AS precio,
              Cantidad AS cant, COALESCE(cantidad_pendiente,0) AS pend
       FROM PedidoItems WHERE PedidoID = ? AND COALESCE(cantidad_pendiente,0) > 0`
    ).all(id);
    if (!lineas.length) return res.status(400).json({ error: "Este pedido no tiene pendientes" });

    // Se valida todo antes de tocar nada.
    const cambios = [];
    for (const x of pedidos) {
      const pid = Number(x?.productoId ?? x?.productId);
      const nuevo = Math.trunc(Number(x?.pendiente));
      const linea = lineas.find((l) => Number(l.pid) === pid);
      if (!linea) return res.status(400).json({ error: `El insumo ${pid} no está pendiente en este pedido` });
      if (!Number.isFinite(nuevo) || nuevo < 0) return res.status(400).json({ error: "Cantidad inválida" });
      if (nuevo > linea.pend) {
        return res.status(400).json({
          error: `De ${linea.nombre} quedaban ${linea.pend} pendientes: no se puede subir a ${nuevo}. Para entregar más, editá el pedido.`,
        });
      }
      if (nuevo !== linea.pend) cambios.push({ ...linea, nuevo });
    }
    if (!cambios.length) return res.json({ ok: true, sinCambios: true });

    // Un pedido despachado no puede quedar sin nada: lo entregado tiene que
    // seguir existiendo en alguna línea.
    const todas = db.prepare(`SELECT PedidoItemID AS rid, Cantidad AS cant, COALESCE(cantidad_pendiente,0) AS pend FROM PedidoItems WHERE PedidoID = ?`).all(id);
    const quedaAlgo = todas.some((l) => {
      const c = cambios.find((x) => x.rid === l.rid);
      return (c ? (l.cant - l.pend) + c.nuevo : l.cant) > 0;
    });
    if (!quedaAlgo) {
      return res.status(400).json({ error: "Así el pedido queda vacío. Si no se entregó nada, conviene borrar el pedido." });
    }

    const borrar = db.prepare(`DELETE FROM PedidoItems WHERE PedidoItemID = ?`);
    const bajar = db.prepare(`UPDATE PedidoItems SET Cantidad = ?, Subtotal = ?, cantidad_pendiente = ? WHERE PedidoItemID = ?`);

    const r = db.transaction(() => {
      let unidades = 0;
      for (const c of cambios) {
        const entregado = Number(c.cant) - Number(c.pend);
        const cantidadNueva = entregado + c.nuevo;
        unidades += Number(c.pend) - c.nuevo;
        // Una línea sin nada entregado y sin pendiente ya no es parte del pedido.
        if (cantidadNueva <= 0) borrar.run(c.rid);
        else bajar.run(cantidadNueva, cantidadNueva * Number(c.precio || 0), c.nuevo, c.rid);
      }
      db.prepare(
        `UPDATE Pedidos SET Total = (SELECT COALESCE(SUM(Subtotal),0) FROM PedidoItems WHERE PedidoID = ?) WHERE PedidoID = ?`
      ).run(id, id);

      const resto = db.prepare(`SELECT COALESCE(SUM(cantidad_pendiente),0) AS n FROM PedidoItems WHERE PedidoID = ?`).get(id).n;
      if (Number(resto) === 0) {
        db.prepare(
          `UPDATE Pedidos SET pendiente_status = NULL, pendiente_closedat = NULL, pendiente_retiro_at = NULL WHERE PedidoID = ?`
        ).run(id);
      }
      return { unidades, restante: Number(resto) };
    })();

    try {
      audit({
        empresaId, usuario: req.user?.username || req.user?.email || null,
        accion: "update", entidad: "Pendiente", entidadId: String(id),
        detalle: "Pendiente corregido: " + cambios.map((c) => `${c.nombre} ${c.pend} → ${c.nuevo}`).join(", "),
      });
    } catch { /* el registro no debe frenar la corrección */ }

    res.json({ ok: true, lineas: cambios.length, unidadesQuitadas: r.unidades, restante: r.restante });
  } catch (e) {
    console.error("[deposito/pendiente cantidades]", e?.message || e);
    res.status(500).json({ error: "No se pudo corregir el pendiente" });
  }
});

router.put("/orders/:id/pendiente/:action", mustWarehouse, (req, res) => {
  try {
    const id = Number(req.params.id);
    const action = String(req.params.action || "").toLowerCase();
    const empresaId = getEmpresaId(req);

    const ped = db.prepare(
      `SELECT PedidoID, empresa_id, pendiente_status FROM Pedidos WHERE PedidoID = ?`
    ).get(id);
    if (!ped) return res.status(404).json({ error: "Pedido no encontrado" });
    if (ped.empresa_id != null && Number(ped.empresa_id) !== Number(empresaId)) {
      return res.status(404).json({ error: "Pedido no encontrado" });
    }

    const pendientes = db.prepare(
      `SELECT ProductoID AS pid, MAX(Nombre) AS nombre, COALESCE(SUM(cantidad_pendiente),0) AS pend
       FROM PedidoItems WHERE PedidoID = ? GROUP BY ProductoID HAVING pend > 0`
    ).all(id);
    if (!pendientes.length) return res.status(400).json({ error: "Este pedido no tiene pendientes" });

    const ahora = ahoraUtcSql();

    /* ELIMINAR lo que quedó pendiente: el depósito decide que eso ya no se
       entrega (pasó mucho tiempo, cambió el mes, se pide de nuevo). No es un
       "retiro": esas unidades nunca salieron.

       Se baja la cantidad de cada línea a lo que efectivamente se entregó y
       se pone el pendiente en 0. Así lo entregado (Cantidad - pendiente) queda
       IGUAL, y por lo tanto:
         - el stock no se toca: sólo refleja lo entregado, y el retiro descuenta
           Cantidad - pendiente (applyOrderStockDiscount);
         - los informes no cambian: cuentan Cantidad - pendiente - devuelto;
         - la foto del despacho no cambia: registra lo que salió.
       Lo único que cambia es que el pedido deja de "deber" esas unidades, y el
       Total pasa a ser el de lo entregado.

       Una línea de la que no salió nada se borra: el editor del depósito no
       admite cantidad 0, así que dejarla en 0 haría el pedido ineditable. */
    if (action === "cancel" || action === "eliminar") {
      const estado = String(ped.pendiente_status || "").toLowerCase();
      // "Listo para retirar" ya registró el movimiento en Control de despachos
      // (lo que se carga en Flexxus). Borrarlo acá dejaría ese movimiento por
      // unidades que nunca salieron.
      if (estado === "closed") {
        return res.status(409).json({
          error: "Este pendiente ya está listo para retirar y quedó registrado en Control de despachos. Si no se va a entregar, avisá para anular ese movimiento.",
        });
      }

      const cab = db.prepare(`SELECT Status, retiro_at FROM Pedidos WHERE PedidoID = ?`).get(id);
      const seDespacho = String(cab?.Status || "").toLowerCase() === "closed" || !!String(cab?.retiro_at || "").trim();
      if (!seDespacho) {
        return res.status(400).json({
          error: "Este pedido todavía no se despachó: lo pendiente se corrige editando el pedido.",
        });
      }

      // Opcional: eliminar sólo algunos insumos. Sin lista, se elimina todo.
      const elegidos = Array.isArray(req.body?.productIds) && req.body.productIds.length
        ? new Set(req.body.productIds.map((x) => Number(x)))
        : null;

      const lineas = db.prepare(
        `SELECT PedidoItemID AS rid, ProductoID AS pid, Nombre AS nombre, Precio AS precio,
                Cantidad AS cant, COALESCE(cantidad_pendiente,0) AS pend
         FROM PedidoItems WHERE PedidoID = ?`
      ).all(id);
      const aTocar = lineas.filter((l) => l.pend > 0 && (!elegidos || elegidos.has(Number(l.pid))));
      if (!aTocar.length) return res.status(400).json({ error: "No hay pendientes para eliminar en lo elegido" });

      // No se puede dejar un pedido despachado sin nada: si no salió ninguna
      // unidad, no es un pendiente, es un pedido que no se entregó.
      const quedan = lineas.filter((l) => {
        const t = aTocar.find((x) => x.rid === l.rid);
        return (t ? l.cant - l.pend : l.cant) > 0;
      });
      if (!quedan.length) {
        return res.status(400).json({
          error: "Si se elimina todo lo pendiente el pedido queda vacío. En ese caso conviene borrar el pedido.",
        });
      }

      const borrar = db.prepare(`DELETE FROM PedidoItems WHERE PedidoItemID = ?`);
      const bajar = db.prepare(
        `UPDATE PedidoItems SET Cantidad = ?, Subtotal = ?, cantidad_pendiente = 0 WHERE PedidoItemID = ?`
      );

      const tx = db.transaction(() => {
        let unidades = 0;
        for (const l of aTocar) {
          const entregado = Number(l.cant) - Number(l.pend);
          unidades += Number(l.pend);
          if (entregado <= 0) borrar.run(l.rid);
          else bajar.run(entregado, entregado * Number(l.precio || 0), l.rid);
        }
        db.prepare(
          `UPDATE Pedidos SET Total = (SELECT COALESCE(SUM(Subtotal),0) FROM PedidoItems WHERE PedidoID = ?) WHERE PedidoID = ?`
        ).run(id, id);

        // Si no quedó nada pendiente, la tarjeta del pendiente desaparece.
        const resto = db.prepare(
          `SELECT COALESCE(SUM(cantidad_pendiente),0) AS n FROM PedidoItems WHERE PedidoID = ?`
        ).get(id).n;
        if (Number(resto) === 0) {
          db.prepare(
            `UPDATE Pedidos SET pendiente_status = NULL, pendiente_closedat = NULL, pendiente_retiro_at = NULL WHERE PedidoID = ?`
          ).run(id);
        }
        return { unidades, restante: Number(resto) };
      });
      const r = tx();

      // Queda registro de qué se dio de baja y quién: la línea ya no existe.
      try {
        const detalle = aTocar.map((l) => `${l.pend} x ${l.nombre}`).join(", ");
        audit({
          empresaId,
          usuario: req.user?.username || req.user?.email || null,
          accion: "delete",
          entidad: "Pendiente",
          entidadId: String(id),
          detalle: `Pendiente eliminado (no se entrega): ${detalle}`,
        });
      } catch { /* el registro no debe frenar la baja */ }

      return res.json({ ok: true, estado: r.restante ? "parcial" : "eliminado", unidades: r.unidades, lineas: aTocar.length });
    }

    const limpiarListo = () => db.prepare(`UPDATE PedidoItems SET pendiente_listo = 0 WHERE PedidoID = ?`).run(id);

    if (action === "prepare") {
      limpiarListo();
      db.prepare(`UPDATE Pedidos SET pendiente_status='preparing', pendiente_closedat=NULL,
        pendiente_retiro_fecha=NULL, pendiente_retiro_hora_desde=NULL, pendiente_retiro_hora_hasta=NULL WHERE PedidoID=?`).run(id);
      return res.json({ ok: true, estado: "preparing" });
    }

    if (action === "reopen") {
      limpiarListo();
      db.prepare(
        `UPDATE Pedidos SET pendiente_status='open', pendiente_closedat=NULL, pendiente_retiro_at=NULL,
           pendiente_retiro_fecha=NULL, pendiente_retiro_hora_desde=NULL, pendiente_retiro_hora_hasta=NULL WHERE PedidoID=?`
      ).run(id);
      return res.json({ ok: true, estado: "open" });
    }

    if (action === "close") {
      let ventana;
      try { ventana = leerVentana(req.body); } catch (e) { return res.status(400).json({ error: e.message }); }
      // Qué sale en esta entrega: por defecto todo lo pendiente. Se puede liberar
      // sólo una parte (lo que hay); el resto sigue pendiente para otra entrega.
      const salen = new Map(pendientes.map((p) => [Number(p.pid), Number(p.pend)]));
      if (Array.isArray(req.body?.items)) {
        for (const p of pendientes) salen.set(Number(p.pid), 0);
        for (const x of req.body.items) {
          const pid = Number(x?.productoId ?? x?.productId);
          const cant = Number(x?.cantidad);
          const p = pendientes.find((q) => Number(q.pid) === pid);
          if (!p) return res.status(400).json({ error: `El insumo ${pid} no está pendiente en este pedido` });
          if (!Number.isInteger(cant) || cant < 0 || cant > Number(p.pend)) {
            return res.status(400).json({ error: `De ${p.nombre} se pueden liberar entre 0 y ${p.pend}.` });
          }
          salen.set(pid, cant);
        }
      }
      if (![...salen.values()].some((c) => c > 0)) return res.status(400).json({ error: "Elegí al menos un insumo para liberar." });

      // Queda el movimiento de esta entrega para el control de despachos.
      const entregados = [...salen].filter(([, c]) => c > 0).map(([productId, cantidad]) => ({ productId, cantidad }));
      const r = registrarEntregaPendientes(id, entregados, { bajarPendiente: false, fecha: ahora });
      if (!r.ok) return res.status(400).json({ error: r.error || "No se pudo registrar la entrega" });
      const lineas = db.prepare(`SELECT PedidoItemID AS rid, ProductoID AS pid, Codigo AS code, Nombre AS name, Precio AS precio,
          COALESCE(cantidad_pendiente,0) AS pend FROM PedidoItems WHERE PedidoID = ? AND COALESCE(cantidad_pendiente,0) > 0 ORDER BY PedidoItemID`).all(id);
      db.transaction(() => {
        const marcar = db.prepare(`UPDATE PedidoItems SET pendiente_listo = ? WHERE PedidoItemID = ?`);
        const resta = new Map(salen);
        for (const l of lineas) {   // un insumo repetido en dos líneas: se reparte en orden
          const va = Math.min(Number(l.pend), resta.get(Number(l.pid)) ?? 0);
          resta.set(Number(l.pid), (resta.get(Number(l.pid)) ?? 0) - va);
          l.va = va;
          marcar.run(va, l.rid);
        }
        db.prepare(`UPDATE Pedidos SET pendiente_status='closed', pendiente_closedat=?,
          pendiente_retiro_fecha=?, pendiente_retiro_hora_desde=?, pendiente_retiro_hora_hasta=? WHERE PedidoID=?`)
          .run(ahora, ventana.fecha, ventana.desde, ventana.hasta, id);
      })();
      try { anotarYLiberarPicking(req, id); }
      catch (e) { console.warn("[deposito] liberar picking (pendiente):", e?.message || e); }

      // Aviso al supervisor (campana + mail), igual que cuando sale el pedido.
      const retira = lineas.filter((l) => l.va > 0).map((l) => ({ code: l.code, name: l.name, qty: l.va, subtotal: l.va * Number(l.precio || 0) }));
      const queda = lineas.filter((l) => l.pend - l.va > 0).map((l) => ({ code: l.code, name: l.name, qty: l.pend - l.va }));
      try {
        const cab = db.prepare(`SELECT EmpleadoID, empresa_id FROM Pedidos WHERE PedidoID = ?`).get(id);
        if (cab?.EmpleadoID) {
          db.prepare("INSERT INTO notifications (empresa_id, empleado_id, tipo, titulo, cuerpo, link) VALUES (?, ?, 'pedido_listo', ?, ?, ?)")
            .run(cab.empresa_id ?? null, cab.EmpleadoID, `Pendiente del pedido #${pad7(id)} listo para retiro`,
              `Lo que había quedado pendiente${queda.length ? " (una parte)" : ""} está listo para retirar desde el ${textoVentana(ventana)}.`,
              "/app/supervisor/mis-pedidos");
        }
      } catch (e) { console.warn("[notif] pendiente close:", e?.message); }
      notifyOrderReady(id, ahora, ventana, { esPendiente: true, retira, queda })
        .catch((e) => console.warn("[deposito] notifyOrderReady (pendiente):", e?.message || e));
      return res.json({ ok: true, estado: "closed", entrega: r.entrega, quedaPendiente: queda.reduce((t, x) => t + x.qty, 0) });
    }

    if (action === "pickup") {
      if (String(ped.pendiente_status || "").toLowerCase() !== "closed") {
        return res.status(400).json({ error: "Primero marcalo como listo para retirar" });
      }
      // Recién al retirarse se descuenta el stock y se baja el pendiente, que es
      // cuando el material efectivamente salió. Sólo lo liberado; si nunca se
      // eligió una parte (pendientes marcados antes de esto), sale todo.
      const lineas = db.prepare(`SELECT PedidoItemID AS rid, ProductoID AS pid, Nombre AS nombre,
          COALESCE(cantidad_pendiente,0) AS pend, COALESCE(pendiente_listo,0) AS listo
        FROM PedidoItems WHERE PedidoID = ? AND COALESCE(cantidad_pendiente,0) > 0`).all(id);
      const hayParte = lineas.some((l) => l.listo > 0);
      const sale = (l) => (hayParte ? Math.min(Number(l.listo), Number(l.pend)) : Number(l.pend));
      const porInsumo = new Map();
      for (const l of lineas) {
        const x = porInsumo.get(l.pid) ?? { productId: Number(l.pid), delta: 0, nombre: l.nombre };
        x.delta += sale(l);
        porInsumo.set(l.pid, x);
      }
      const st = applyOrderStockDelta(id, [...porInsumo.values()].filter((d) => d.delta > 0), { permitirNegativo: false });
      if (!st.ok) {
        return res.status(400).json({
          error: "No hay stock suficiente para entregar esos pendientes",
          faltantes: st.faltantes || null,
        });
      }
      const resto = db.transaction(() => {
        const bajar = db.prepare(`UPDATE PedidoItems SET cantidad_pendiente = ?, pendiente_listo = 0 WHERE PedidoItemID = ?`);
        for (const l of lineas) bajar.run(Number(l.pend) - sale(l), l.rid);
        const n = Number(db.prepare(`SELECT COALESCE(SUM(cantidad_pendiente),0) AS n FROM PedidoItems WHERE PedidoID = ?`).get(id).n);
        if (n > 0) {
          // Lo que no se liberó vuelve a "Pendientes" para la próxima entrega.
          db.prepare(`UPDATE Pedidos SET pendiente_status='open', pendiente_closedat=NULL, pendiente_retiro_at=NULL,
            pendiente_retiro_fecha=NULL, pendiente_retiro_hora_desde=NULL, pendiente_retiro_hora_hasta=NULL WHERE PedidoID=?`).run(id);
        } else {
          db.prepare(`UPDATE Pedidos SET pendiente_status='closed', pendiente_retiro_at=? WHERE PedidoID=?`).run(ahora, id);
        }
        return n;
      })();
      return res.json({ ok: true, estado: resto > 0 ? "parcial" : "retirado", quedaPendiente: resto });
    }

    return res.status(400).json({ error: "Acción inválida" });
  } catch (e) {
    console.error("[deposito/pendiente]", e.message);
    res.status(500).json({ error: "No se pudo actualizar el pendiente" });
  }
});

/* ========================= Devoluciones =========================

   Las carga el DEPÓSITO, que es quien recibe la mercadería, buscando por el
   número de remito que trae el supervisor. Se aplican en el momento: no hay
   pedido-y-aprobación, porque la carga quien la recibe.

   Dos clases, según el insumo:
     · retornable (tacho, contenedor): vuelve al stock, pero el servicio lo usó
       igual, así que NO se le descuenta del consumo.
     · el resto (bolsas, papel): vuelve al stock y se descuenta. Salen 500,
       vuelven 200, consumió 300.
   La marca vive en Productos.retornable y se define una vez por insumo. */

function numeroDeRemito(valor) {
  const n = Number(String(valor ?? "").replace(/[^0-9]/g, ""));
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** Lo entregado y lo ya devuelto de un pedido, por insumo. */
function lineasDevolubles(pedidoId) {
  const items = db.prepare(`
    SELECT i.ProductoID AS productoId,
           MAX(COALESCE(i.Nombre, '')) AS nombre,
           MAX(COALESCE(i.Codigo, '')) AS codigo,
           COALESCE(SUM(i.Cantidad), 0) AS pedido,
           COALESCE(SUM(i.cantidad_pendiente), 0) AS pendiente,
           COALESCE(MAX(i.Precio), 0) AS precio
    FROM PedidoItems i WHERE i.PedidoID = ?
    GROUP BY i.ProductoID
  `).all(pedidoId);

  const dev = db.prepare(`
    SELECT producto_id AS pid, COALESCE(SUM(cantidad), 0) AS devuelto
    FROM devoluciones WHERE pedido_id = ? AND LOWER(COALESCE(estado,'')) IN ('pendiente','aprobada')
    GROUP BY producto_id
  `).all(pedidoId);
  const yaDevuelto = new Map(dev.map((d) => [String(d.pid), Number(d.devuelto || 0)]));

  const marcas = new Map(
    db.prepare(`SELECT p.ProductID AS id, COALESCE(p.retornable, 0) AS r, COALESCE(p.pregunta_estado, 0) AS pe,
                       (p.computa_siempre_desde IS NOT NULL AND datetime(x.Fecha) >= datetime(p.computa_siempre_desde)) AS cs
                  FROM Productos p LEFT JOIN Pedidos x ON x.PedidoID = ?`).all(pedidoId)
      .map((p) => [String(p.id), { retornable: Number(p.r) === 1, preguntaEstado: Number(p.pe) || 0, computaSiempre: Number(p.cs) === 1 }])
  );

  return items.map((it) => {
    // Lo que quedó pendiente nunca salió del depósito: no se puede devolver.
    const entregado = Math.max(0, Number(it.pedido) - Number(it.pendiente));
    const devuelto = yaDevuelto.get(String(it.productoId)) || 0;
    const marca = marcas.get(String(it.productoId)) || {};
    return {
      productoId: String(it.productoId),
      nombre: it.nombre,
      codigo: it.codigo,
      precio: Number(it.precio),
      entregado,
      devuelto,
      disponible: Math.max(0, entregado - devuelto),
      retornable: marca.retornable === true,
      // Contenedor de un pedido desde su fecha: vuelve al stock pero se cobra igual.
      computaSiempre: marca.retornable === true && marca.computaSiempre === true,
      // 0 = no se pregunta, 1 = líquido ("¿cuánto queda?"),
      // 2 = herramienta ("¿en qué estado volvió?").
      // A un "va y vuelve" no se le pregunta nada: ya se sabe que se usó.
      preguntaEstado: marca.retornable === true ? 0 : marca.preguntaEstado,
    };
  }).filter((l) => l.entregado > 0);
}

// Buscar el pedido por número de remito, para cargarle la devolución.
/**
 * Buscar remitos por nombre de servicio.
 *
 * El supervisor no siempre trae el número: a veces sólo dice de qué servicio
 * es. Devuelve los remitos YA RETIRADOS de los servicios que coinciden, que
 * son los únicos sobre los que se puede devolver algo.
 */
router.get("/devoluciones/buscar", mustWarehouse, (req, res) => {
  try {
    const q = String(req.query.q ?? "").trim();
    if (q.length < 2) return res.json({ remitos: [] });

    const like = `%${normalizarBusqueda(q)}%`;
    const remitos = db.prepare(`
      SELECT p.PedidoID AS id, p.Fecha AS fecha, p.retiro_at AS retiroAt,
             s.ServicioNombre AS servicio,
             (SELECT COUNT(*) FROM PedidoItems i WHERE i.PedidoID = p.PedidoID) AS lineas
        FROM Pedidos p
        LEFT JOIN Servicios s ON CAST(s.ServiciosID AS INTEGER) = CAST(p.ServicioID AS INTEGER)
       WHERE p.empresa_id = @empresaId AND p.deleted_at IS NULL
         AND TRIM(COALESCE(p.retiro_at, '')) <> ''
         AND ${sinAcentosSql("s.ServicioNombre")} LIKE @like
       ORDER BY p.retiro_at DESC
       LIMIT 40
    `).all({ empresaId: getEmpresaId(req), like });

    res.json({ remitos: remitos.map((r) => ({ ...r, numero: String(r.id).padStart(7, "0") })) });
  } catch (e) {
    console.error("[deposito/devoluciones/buscar]", e?.message || e);
    res.status(500).json({ error: "No se pudo buscar" });
  }
});

router.get("/devoluciones/remito/:numero", mustWarehouse, (req, res) => {
  try {
    const empresaId = getEmpresaId(req);
    const id = numeroDeRemito(req.params.numero);
    if (!id) return res.status(400).json({ error: "Poné el número de remito" });

    const ped = db.prepare(`
      SELECT p.PedidoID AS id, p.Fecha AS fecha, p.retiro_at AS retiroAt, p.Status AS status,
             p.ServicioID AS servicioId, s.ServicioNombre AS servicio, p.empresa_id AS empresaId,
             p.deleted_at AS borradoAt
      FROM Pedidos p LEFT JOIN Servicios s ON CAST(s.ServiciosID AS INTEGER) = CAST(p.ServicioID AS INTEGER)
      WHERE p.PedidoID = ?
    `).get(id);

    if (!ped || Number(ped.empresaId ?? empresaId) !== Number(empresaId) || ped.borradoAt) {
      return res.status(404).json({ error: `No existe el remito #${String(id).padStart(7, "0")}` });
    }
    const retirado = String(ped.retiroAt || "").trim() !== "";
    if (!retirado) {
      return res.status(409).json({
        error: `El remito #${String(id).padStart(7, "0")} todavía no se retiró, así que no hay nada para devolver.`,
      });
    }

    res.json({
      ok: true,
      pedido: {
        id: ped.id, numero: String(ped.id).padStart(7, "0"),
        fecha: ped.fecha, retiroAt: ped.retiroAt,
        servicioId: ped.servicioId, servicio: ped.servicio || "Sin servicio",
      },
      items: lineasDevolubles(ped.id),
    });
  } catch (e) {
    console.error("[deposito/devoluciones remito]", e?.message || e);
    res.status(500).json({ error: "No se pudo buscar el remito" });
  }
});

// Registrar la devolución: suma stock y, si corresponde, descuenta el consumo.
/* ============== Movimientos entre depósitos ==============
   La planilla igual a la de Flexxus. Sale de lo que ya pasó en el depósito
   (despachos y devoluciones), no de la cola: por eso sirve desde hoy, aunque
   Flexxus todavía no esté enganchado.                                        */

router.get("/movimientos", mustWarehouse, (req, res) => {
  try {
    const q = req.query || {};
    // Sólo Kazaro usa Flexxus, y sólo si ya se definió la fecha de corte.
    const corte = getEmpresaId(req) === 1 ? corteUtc() : null;
    const estados = corte ? estadosDeCarga(db, corte) : new Map();
    const faltan = [...estados].filter(([, e]) => e !== "si").map(([c]) => c);
    const datos = movimientos.listar(db, {
      empresaId: getEmpresaId(req),
      claves: corte && q.carga === "pendientes" ? faltan : null,
      tipo: q.tipo || null,
      desde: q.desde || null,
      hasta: q.hasta || null,
      deposito: q.deposito || null,
      busqueda: q.q || "",
      limite: q.limit,
      offset: q.offset,
    });
    for (const r of datos.rows) {
      r.responsable = r.empleadoId ? getEmployeeDisplayName(r.empleadoId) : null;
      r.carga = estados.get(r.clave) ?? null;
    }
    res.json(corte ? { ...datos, controlaCarga: true, faltanCargar: faltan.length } : datos);
  } catch (e) {
    console.error("[deposito/movimientos]", e?.message || e);
    res.status(500).json({ error: "No se pudieron leer los movimientos" });
  }
});

// Tildar que un movimiento ya se cargó en Flexxus. No escribe nada allá.
router.put("/movimientos/:clave/cargado", mustWarehouse, (req, res) => {
  try {
    const corte = getEmpresaId(req) === 1 ? corteUtc() : null;
    if (!corte) return res.status(400).json({ error: "El control de carga en Flexxus no está activo" });
    if (typeof req.body?.cargado !== "boolean") return res.status(400).json({ error: "Falta decir si está cargado" });
    const usuario = req.user?.username || req.user?.email || null;
    const r = marcarCargado(db, corte, req.params.clave, req.body.cargado, usuario);
    if (!r.ok) return res.status(404).json({ error: r.error });
    audit({
      empresaId: 1, usuario, accion: "update", entidad: "MovimientoFlexxus", entidadId: String(req.params.clave),
      detalle: req.body.cargado ? "Marcado como cargado en Flexxus" : "Desmarcado",
    });
    res.json(r);
  } catch (e) {
    console.error("[deposito/movimientos/cargado]", e?.message || e);
    res.status(500).json({ error: "No se pudo guardar" });
  }
});

router.get("/movimientos/depositos", mustWarehouse, (req, res) => {
  try {
    res.json({ depositos: movimientos.depositosConMovimientos(db, getEmpresaId(req)) });
  } catch (e) {
    console.error("[deposito/movimientos/depositos]", e?.message || e);
    res.status(500).json({ error: "No se pudieron leer los depósitos" });
  }
});

router.get("/movimientos/:clave", mustWarehouse, (req, res) => {
  try {
    const r = movimientos.detalle(db, req.params.clave, getEmpresaId(req));
    if (!r.ok) return res.status(404).json(r);
    res.json(r);
  } catch (e) {
    console.error("[deposito/movimientos/detalle]", e?.message || e);
    res.status(500).json({ error: "No se pudo abrir el movimiento" });
  }
});

/* ===================== Remanentes =====================
   Lo que volvió abierto, usado o roto espera acá a que alguien lo revise, en
   vez de mezclarse con el stock general. De acá sale por dos puertas: al
   stock (sirve, se reutiliza) o descartado (se venció, se rompió, se tira).
   Sin estas dos puertas sería un pozo donde todo entra y nada sale.          */
   /* ========================= Toma de inventario =========================
   Como en Flexxus: se abre, se carga lo contado y al cerrar se ajustan las
   diferencias. La lógica está en ../inventarios.js.                        */
// Orden de pago / de compra impresa. `armar` devuelve el PDF; su detalle trae empresa y número.
async function enviarPdf(res, armar) {
  try {
    const buffer = await armar();
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", "inline");
    return res.send(buffer);
  } catch (e) {
    if (e?.status) return res.status(e.status).json({ error: e.message });
    console.error("[deposito] PDF:", e);
    return res.status(500).json({ error: "No se pudo generar el PDF." });
  }
}

function inventarioResponde(res, hacer) {
  try {
    res.json(hacer());
  } catch (e) {
    if (e.status) return res.status(e.status).json({ error: e.message });
    console.error("[deposito]", e);
    res.status(500).json({ error: "No se pudo completar la operación" });
  }
}
const quien = (req) => req.user?.username || req.user?.email || null;

router.get("/inventarios", mustWarehouse, (req, res) =>
  inventarioResponde(res, () => ({ rows: inventarios.listar(db, getEmpresaId(req)) })));
router.post("/inventarios", mustWarehouse, (req, res) =>
  inventarioResponde(res, () => inventarios.crear(db, { empresaId: getEmpresaId(req), nombre: req.body?.nombre, usuario: quien(req) })));
router.get("/inventarios/:id", mustWarehouse, (req, res) =>
  inventarioResponde(res, () => inventarios.detalle(db, getEmpresaId(req), req.params.id)));
router.put("/inventarios/:id/items/:productoId", mustWarehouse, (req, res) =>
  inventarioResponde(res, () => inventarios.guardarConteo(db, { empresaId: getEmpresaId(req), id: req.params.id,
    productoId: req.params.productoId, contado: req.body?.contado ?? null, usuario: quien(req) })));
router.post("/inventarios/:id/cerrar", mustWarehouse, (req, res) =>
  inventarioResponde(res, () => inventarios.cerrar(db, { empresaId: getEmpresaId(req), id: req.params.id, usuario: quien(req) })));

/* ========================= Proveedores =========================
   La ficha de cada proveedor (CUIT, IVA, Ingresos Brutos, contacto).
   La lógica está en ../proveedores.js. Usa el mismo inventarioResponde. */
router.get("/proveedores", mustWarehouse, (req, res) =>
  inventarioResponde(res, () => ({
    rows: (() => {
      const saldo = facturasCompra.saldos(db, getEmpresaId(req));
      return proveedores.listar(db, getEmpresaId(req)).map((p) => ({ ...p, saldo: saldo.get(p.id) ?? 0 }));
    })(),
    condicionesIva: proveedores.CONDICIONES_IVA,
    condicionesIibb: proveedores.CONDICIONES_IIBB,
    provincias: proveedores.PROVINCIAS,
  })));
router.post("/proveedores", mustWarehouse, (req, res) =>
  inventarioResponde(res, () => proveedores.crear(db, { empresaId: getEmpresaId(req), datos: req.body, usuario: quien(req) })));
router.put("/proveedores/:id", mustWarehouse, (req, res) =>
  inventarioResponde(res, () => proveedores.editar(db, { empresaId: getEmpresaId(req), id: req.params.id, datos: req.body, usuario: quien(req) })));
// Cuenta corriente (parte 3c): facturas, notas de crédito/débito y saldo.
router.get("/proveedores/:id/cuenta", mustWarehouse, (req, res) =>
  inventarioResponde(res, () => facturasCompra.cuentaCorriente(db, { empresaId: getEmpresaId(req), proveedorId: req.params.id })));
router.post("/proveedores/:id/notas", mustWarehouse, (req, res) =>
  inventarioResponde(res, () => facturasCompra.cargarNota(db, {
    empresaId: getEmpresaId(req), proveedorId: req.params.id, tipo: req.body?.tipo, comprobante: req.body?.comprobante,
    fecha: req.body?.fecha, observaciones: req.body?.observaciones, usuario: quien(req),
  })));
// Parte 4: órdenes de compra.
router.get("/ordenes-compra", mustWarehouse, (req, res) =>
  inventarioResponde(res, () => ({ rows: ordenesCompra.listarOrdenes(db, {
    empresaId: getEmpresaId(req), estado: req.query?.estado || null, proveedorId: req.query?.proveedorId || null }) })));
router.get("/ordenes-compra/:id/pdf", mustWarehouse, (req, res) =>
  enviarPdf(res, () => ordenCompraPdfBuffer({
    ...ordenesCompra.detalleOrden(db, { empresaId: getEmpresaId(req), ordenId: req.params.id }),
    empresa: db.prepare(`SELECT nombre FROM Empresas WHERE EmpresaID = ?`).get(getEmpresaId(req))?.nombre ?? "",
  })));
router.get("/ordenes-compra/:id", mustWarehouse, (req, res) =>
  inventarioResponde(res, () => ordenesCompra.detalleOrden(db, { empresaId: getEmpresaId(req), ordenId: req.params.id })));
router.post("/ordenes-compra", mustWarehouse, (req, res) =>
  inventarioResponde(res, () => ordenesCompra.crearOrden(db, {
    empresaId: getEmpresaId(req), proveedorId: req.body?.proveedorId, fecha: req.body?.fecha, entregaEstimada: req.body?.entregaEstimada,
    observaciones: req.body?.observaciones, items: req.body?.items, usuario: quien(req) })));
router.post("/ordenes-compra/:id/:accion", mustWarehouse, (req, res) =>
  inventarioResponde(res, () => ordenesCompra.terminarOrden(db, {
    empresaId: getEmpresaId(req), ordenId: req.params.id, accion: req.params.accion, motivo: req.body?.motivo, usuario: quien(req) })));

// Parte 5: stock disponible (real − lo pedido que todavía no salió).
router.get("/stock-disponible", mustWarehouse, (req, res) =>
  inventarioResponde(res, () => ({ rows: stockDisponible(db, { empresaId: getEmpresaId(req) }) })));
router.get("/stock-disponible/:productoId", mustWarehouse, (req, res) =>
  inventarioResponde(res, () => ({ rows: pedidosDeInsumo(db, { empresaId: getEmpresaId(req), productoId: req.params.productoId })
    .map((r) => ({ ...r, numero: pad7(r.pedidoId), servicio: r.servicioId ? getServiceNameById(String(r.servicioId)) || `Servicio ${r.servicioId}` : null })) })));

// Parte 6: marcas y unidades de medida (:tipo = marcas | unidades, se valida adentro).
router.get("/catalogos/:tipo", mustWarehouse, (req, res) =>
  inventarioResponde(res, () => ({ rows: marcasUnidades.listar(db, { empresaId: getEmpresaId(req), tipo: req.params.tipo }) })));
router.post("/catalogos/:tipo", mustWarehouse, (req, res) =>
  inventarioResponde(res, () => marcasUnidades.crear(db, { empresaId: getEmpresaId(req), tipo: req.params.tipo, body: req.body })));
router.put("/catalogos/:tipo/:id", mustWarehouse, (req, res) =>
  inventarioResponde(res, () => marcasUnidades.editar(db, { empresaId: getEmpresaId(req), tipo: req.params.tipo, id: req.params.id, body: req.body })));

// Parte 3e: libro IVA compras del mes.
router.get("/libro-iva-compras", mustWarehouse, (req, res) =>
  inventarioResponde(res, () => facturasCompra.libroIvaCompras(db, { empresaId: getEmpresaId(req), periodo: req.query?.periodo })));
// Parte 3d: pagos (órdenes de pago) y su anulación.
router.post("/proveedores/:id/pagos", mustWarehouse, (req, res) =>
  inventarioResponde(res, () => facturasCompra.registrarPago(db, {
    empresaId: getEmpresaId(req), proveedorId: req.params.id, fecha: req.body?.fecha, medios: req.body?.medios,
    imputaciones: req.body?.imputaciones, observaciones: req.body?.observaciones, usuario: quien(req),
  })));
router.get("/proveedores/:id/pagos/:pagoId/pdf", mustWarehouse, (req, res) =>
  enviarPdf(res, () => ordenPagoPdfBuffer(facturasCompra.detallePago(db, { empresaId: getEmpresaId(req), proveedorId: req.params.id, pagoId: req.params.pagoId }))));
router.post("/proveedores/:id/pagos/:pagoId/anular", mustWarehouse, (req, res) =>
  inventarioResponde(res, () => facturasCompra.anularPago(db, {
    empresaId: getEmpresaId(req), proveedorId: req.params.id, pagoId: req.params.pagoId, motivo: req.body?.motivo, usuario: quien(req),
  })));

router.get("/remanentes", mustWarehouse, (req, res) => {
  try {
    const rows = db.prepare(
      `SELECT ProductID AS productoId, ProductName AS nombre, Code AS codigo,
              COALESCE(stock_remanente, 0) AS remanente,
              COALESCE(Stock, 0) AS stock, COALESCE(Precio, 0) AS precio
         FROM Productos
        WHERE empresa_id = ? AND COALESCE(stock_remanente, 0) > 0
        ORDER BY ProductName COLLATE NOCASE`
    ).all(getEmpresaId(req));
    res.json({
      rows,
      unidades: rows.reduce((a, r) => a + r.remanente, 0),
      monto: rows.reduce((a, r) => a + r.remanente * r.precio, 0),
    });
  } catch (e) {
    console.error("[deposito/remanentes]", e?.message || e);
    res.status(500).json({ error: "No se pudieron leer los remanentes" });
  }
});

/**
 * Saca unidades del remanente. `accion` decide a dónde van.
 * No toca el consumo del servicio: eso ya se decidió al devolver.
 */
router.put("/remanentes/:productoId", mustWarehouse, (req, res) => {
  try {
    const empresaId = getEmpresaId(req);
    const productoId = req.params.productoId;
    const accion = String(req.body?.accion ?? "");
    if (!["al_stock", "descartar"].includes(accion)) {
      return res.status(400).json({ error: "Acción inválida" });
    }

    const prod = db.prepare(
      `SELECT ProductID AS id, ProductName AS nombre, Code AS codigo,
              COALESCE(Stock,0) AS stock, COALESCE(stock_remanente,0) AS remanente
         FROM Productos WHERE ProductID = ? AND empresa_id = ?`
    ).get(productoId, empresaId);
    if (!prod) return res.status(404).json({ error: "Insumo no encontrado" });

    const cant = Math.trunc(Number(req.body?.cantidad));
    if (!Number.isFinite(cant) || cant <= 0) {
      return res.status(400).json({ error: "Poné cuántas unidades." });
    }
    if (cant > prod.remanente) {
      return res.status(400).json({ error: `Sólo hay ${prod.remanente} en remanentes.` });
    }

    const motivo = String(req.body?.motivo ?? "").trim();
    if (accion === "descartar" && !motivo) {
      return res.status(400).json({ error: "Poné por qué se descarta." });
    }

    db.transaction(() => {
      db.prepare(`UPDATE Productos SET stock_remanente = COALESCE(stock_remanente,0) - ? WHERE ProductID = ?`)
        .run(cant, prod.id);
      if (accion === "al_stock") {
        db.prepare(`UPDATE Productos SET Stock = COALESCE(Stock,0) + ? WHERE ProductID = ?`).run(cant, prod.id);
        registrarCambioProducto({
          productId: prod.id, nombre: prod.nombre, codigo: prod.codigo, campo: "stock",
          anterior: prod.stock, nuevo: prod.stock + cant,
          tipo: "remanente", usuario: req.user?.username || req.user?.email || null,
        });
      }
    })();

    audit({
      empresaId, usuario: req.user?.username || req.user?.email || null,
      accion: "update", entidad: "Remanente", entidadId: String(prod.id),
      detalle: accion === "al_stock"
        ? `${cant} u. de "${prod.nombre}" pasaron de remanentes al stock${motivo ? ` — ${motivo}` : ""}`
        : `${cant} u. de "${prod.nombre}" se descartaron de remanentes — ${motivo}`,
    });

    res.json({
      ok: true, productoId: String(prod.id), accion, cantidad: cant,
      remanenteNuevo: prod.remanente - cant,
      stockNuevo: prod.stock + (accion === "al_stock" ? cant : 0),
    });
  } catch (e) {
    console.error("[deposito/remanentes PUT]", e?.message || e);
    res.status(500).json({ error: "No se pudo mover el remanente" });
  }
});

/**
 * Qué pasa con cada línea según lo que contestó el depósito.
 *
 * La regla es una sola: lo que vuelve COMO NUEVO entra al stock general;
 * cualquier otra cosa va a remanentes y espera que alguien la revise. Si
 * medio bidón entrara al stock general figuraría como un bidón lleno.
 *
 * Y la plata se decide aparte: sólo se le cobra al servicio lo que gastó
 * ('usado') o lo que rompió ('roto'). Un bidón abierto pero casi entero va a
 * remanentes y aun así se le descuenta: dónde entra la mercadería y a quién
 * se le cobra son dos preguntas distintas.
 *
 * Los textos de la pantalla salen de acá: líquidos (pregunta_estado = 1)
 * contestan cuánto queda, herramientas (= 2) en qué estado volvieron.
 */
const DESTINOS = {
  sin_abrir:   { tipo: "no_usado",   aRemanente: false, cobra: false },
  buen_estado: { tipo: "no_usado",   aRemanente: false, cobra: false },
  casi_lleno:  { tipo: "casi_lleno", aRemanente: true,  cobra: false },
  usado:       { tipo: "usado",      aRemanente: true,  cobra: true  },
  roto:        { tipo: "roto",       aRemanente: true,  cobra: true  },
};

router.post("/devoluciones", mustWarehouse, (req, res) => {
  try {
    const empresaId = getEmpresaId(req);
    const id = numeroDeRemito(req.body?.pedidoId);
    const motivo = String(req.body?.motivo || "").trim() || "Devolución en depósito";
    const pedidas = Array.isArray(req.body?.items) ? req.body.items : [];
    if (!id) return res.status(400).json({ error: "Falta el remito" });
    if (!pedidas.length) return res.status(400).json({ error: "No hay nada para devolver" });

    const ped = db.prepare(`SELECT PedidoID AS id, empresa_id AS empresaId, retiro_at AS retiroAt, deleted_at AS borradoAt FROM Pedidos WHERE PedidoID = ?`).get(id);
    if (!ped || Number(ped.empresaId ?? empresaId) !== Number(empresaId) || ped.borradoAt) {
      return res.status(404).json({ error: "Remito no encontrado" });
    }
    if (String(ped.retiroAt || "").trim() === "") {
      return res.status(409).json({ error: "El remito todavía no se retiró." });
    }

    // Se valida todo antes de tocar nada: o entra la devolución entera o ninguna.
    const disponibles = new Map(lineasDevolubles(id).map((l) => [l.productoId, l]));
    const validadas = [];
    for (const p of pedidas) {
      const pid = String(p?.productoId ?? "");
      const cant = Math.trunc(Number(p?.cantidad));
      if (!pid || !Number.isFinite(cant) || cant <= 0) continue;
      const linea = disponibles.get(pid);
      if (!linea) return res.status(400).json({ error: `El insumo ${pid} no está en ese remito` });
      if (cant > linea.disponible) {
        return res.status(400).json({ error: `De ${linea.nombre} sólo se pueden devolver ${linea.disponible}` });
      }
      const estado = linea.preguntaEstado ? String(p?.estado ?? "") : "";
      const { tipo, aRemanente, cobra } = DESTINOS[estado] ?? DESTINOS.sin_abrir;
      validadas.push({ ...linea, cantidad: cant, tipo, aRemanente, usado: cobra });
    }
    if (!validadas.length) return res.status(400).json({ error: "No hay nada para devolver" });

    const ins = db.prepare(`
      INSERT INTO devoluciones (pedido_id, producto_id, cantidad, motivo, empresa_id, solicitante_id, aprobador_id, estado, tipo, fecha_resolucion)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'aprobada', ?, datetime('now'))
    `);
    const stockActual = db.prepare(
      `SELECT COALESCE(Stock, 0) AS s, COALESCE(stock_remanente, 0) AS rem,
              ProductName AS n, Code AS c FROM Productos WHERE ProductID = ?`);
    const subirStock = db.prepare(`UPDATE Productos SET Stock = COALESCE(Stock, 0) + ? WHERE ProductID = ?`);
    const subirRemanente = db.prepare(
      `UPDATE Productos SET stock_remanente = COALESCE(stock_remanente, 0) + ? WHERE ProductID = ?`);

    const hecho = db.transaction(() => {
      const salida = [];
      for (const v of validadas) {
        const antes = stockActual.get(v.productoId);
        // Un "va y vuelve" entra al stock general aunque se haya usado: el
        // tacho vuelve entero y se presta de nuevo.
        const aRemanente = v.aRemanente && !v.retornable;

        if (aRemanente) subirRemanente.run(v.cantidad, v.productoId);
        else subirStock.run(v.cantidad, v.productoId);

        ins.run(id, v.productoId, v.cantidad, motivo, empresaId, req.user.id, req.user.id,
          v.retornable ? "retornable" : v.tipo);

        // El historial del producto es el del stock general. Lo que entra a
        // remanentes no se registra ahí porque el stock no se movió; queda en
        // la auditoría y en la fila de `devoluciones`.
        if (!aRemanente) {
          registrarCambioProducto({
            productId: v.productoId, nombre: antes?.n ?? v.nombre, codigo: antes?.c ?? v.codigo,
            campo: "stock", anterior: Number(antes?.s ?? 0), nuevo: Number(antes?.s ?? 0) + v.cantidad,
            tipo: "devolucion", usuario: req.user?.username || req.user?.email || null,
          });
        }
        salida.push({
          ...v, aRemanente,
          stockNuevo: Number(antes?.s ?? 0) + (aRemanente ? 0 : v.cantidad),
          remanenteNuevo: Number(antes?.rem ?? 0) + (aRemanente ? v.cantidad : 0),
        });
      }
      return salida;
    })();

    const unidades = (lista) => lista.reduce((a, h) => a + h.cantidad, 0);
    const retornables = hecho.filter((h) => h.retornable);
    const usados = hecho.filter((h) => !h.retornable && h.usado);
    const descuentan = hecho.filter((h) => !h.retornable && !h.usado);
    const aRemanentes = hecho.filter((h) => h.aRemanente);
    audit({
      empresaId, usuario: req.user?.username || req.user?.email || null,
      accion: "update", entidad: "Devolucion", entidadId: String(id),
      detalle: `Remito #${String(id).padStart(7, "0")}: ${hecho.length} insumo(s) devueltos`
        + ` (${unidades(descuentan)} u. que se descuentan del consumo`
        + `, ${unidades(usados)} u. que se le cobran igual`
        + `, ${unidades(aRemanentes)} u. que fueron a remanentes`
        + ` y ${unidades(retornables)} u. retornables)`
        + ` — ${motivo}`,
    });

    res.json({
      ok: true,
      remito: String(id).padStart(7, "0"),
      devueltos: hecho.map((h) => ({
        productoId: h.productoId, nombre: h.nombre, cantidad: h.cantidad,
        retornable: h.retornable, computaSiempre: h.computaSiempre === true, usado: h.usado === true, stockNuevo: h.stockNuevo,
        aRemanente: h.aRemanente === true, remanenteNuevo: h.remanenteNuevo,
      })),
      unidadesDescontadas: unidades(descuentan),
      unidadesRetornables: unidades(retornables),
      unidadesUsadas: unidades(usados),
      unidadesARemanentes: unidades(aRemanentes),
    });
  } catch (e) {
    console.error("[deposito/devoluciones POST]", e?.message || e);
    res.status(500).json({ error: "No se pudo registrar la devolución" });
  }
});

// Lo devuelto últimamente, para ver qué se cargó y poder revisar.
router.get("/devoluciones", mustWarehouse, (req, res) => {
  try {
    const empresaId = getEmpresaId(req);
    const limite = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
    const rows = db.prepare(`
      SELECT d.id, d.pedido_id AS pedidoId, d.cantidad, d.motivo, d.tipo, d.fecha_resolucion AS fecha,
             COALESCE(pr.ProductName, '') AS insumo, COALESCE(s.ServicioNombre, '') AS servicio,
             COALESCE(e.Nombre || ' ' || COALESCE(e.Apellido, ''), '') AS quien
      FROM devoluciones d
      LEFT JOIN Productos pr ON CAST(pr.ProductID AS TEXT) = CAST(d.producto_id AS TEXT)
      LEFT JOIN Pedidos p ON p.PedidoID = d.pedido_id
      LEFT JOIN Servicios s ON CAST(s.ServiciosID AS INTEGER) = CAST(p.ServicioID AS INTEGER)
      LEFT JOIN Empleados e ON e.EmpleadosID = d.aprobador_id
      WHERE COALESCE(d.empresa_id, 1) = ? AND LOWER(COALESCE(d.estado,'')) = 'aprobada'
      ORDER BY d.id DESC LIMIT ?
    `).all(empresaId, limite);
    res.json({ ok: true, rows: rows.map((r) => ({ ...r, remito: String(r.pedidoId).padStart(7, "0") })) });
  } catch (e) {
    console.error("[deposito/devoluciones GET]", e?.message || e);
    res.status(500).json({ error: "No se pudieron cargar las devoluciones" });
  }
});

router.get("/despachos", mustWarehouse, (req, res) => {
  try {
    const empresaId = getEmpresaId(req);
    repararFotosFaltantes(empresaId);

    // Se lee de la FOTO del despacho: el detalle tal como estaba cuando el
    // pedido se marcó listo para retirar. Es lo que quedó en Flexxus, así que
    // no cambia aunque después se edite el pedido.
    const dia = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || "").trim()) ? String(v).trim() : null);
    const desde = dia(req.query.desde);
    const hasta = dia(req.query.hasta);
    // Las fechas viejas se guardaron con formato ISO ("...T12:00:00.000Z") y las
    // nuevas con el de la base ("... 12:00:00"). Al comparar como texto la "T"
    // queda DESPUÉS del espacio, así que un pedido cerrado de noche se salía del
    // rango del día. Se normaliza la columna antes de comparar.
    // Se usa la fecha de CADA ÍTEM: un pedido despachado en dos tandas tiene
    // dos fechas distintas, y en Flexxus son dos movimientos separados.
    // Los ítems viejos sin fecha propia caen a la del pedido.
    const FECHA_CMP = `REPLACE(SUBSTR(COALESCE(i.fecha_despacho, d.fecha_despacho),1,19),'T',' ')`;
    // La empresa se toma del PEDIDO, no de la foto: si una foto vieja quedó sin
    // empresa_id, el pedido igual se sigue viendo.
    const cond = ["COALESCE(p.empresa_id, d.empresa_id) = @empresaId", "p.deleted_at IS NULL"];
    const params = { empresaId };
    if (desde) { cond.push(`${FECHA_CMP} >= @desdeUtc`); params.desdeUtc = `${desde} 03:00:00`; }
    if (hasta) {
      const dd = new Date(`${hasta}T00:00:00Z`); dd.setUTCDate(dd.getUTCDate() + 1);
      cond.push(`${FECHA_CMP} < @hastaUtc`); params.hastaUtc = `${dd.toISOString().slice(0, 10)} 03:00:00`;
    }
    const where = `WHERE ${cond.join(" AND ")}`;
    const FROM = `FROM pedido_despacho d
      JOIN pedido_despacho_items i ON i.pedido_id = d.pedido_id
      JOIN Pedidos p ON p.PedidoID = d.pedido_id`;

    // Totales por artículo
    const articulos = db.prepare(`
      SELECT i.producto_id AS productId,
             COALESCE(NULLIF(TRIM(MAX(i.codigo)),''),'') AS codigo,
             COALESCE(NULLIF(TRIM(MAX(i.nombre)),''),'Sin nombre') AS nombre,
             COUNT(DISTINCT d.pedido_id) AS pedidos,
             COALESCE(SUM(i.cantidad),0) AS unidades,
             COALESCE(SUM(i.subtotal),0) AS monto
      ${FROM} ${where}
      GROUP BY i.producto_id
      HAVING unidades > 0
      ORDER BY unidades DESC, nombre COLLATE NOCASE
    `).all(params).map((r) => ({
      productId: Number(r.productId || 0), codigo: r.codigo, nombre: r.nombre,
      pedidos: Number(r.pedidos || 0), unidades: Number(r.unidades || 0), monto: Number(r.monto || 0),
    }));

    // Detalle de un artículo: UNA fila por pedido. Si un servicio pidió dos
    // veces, aparecen las dos, sin sumarse. Se ordena por FECHA (cuándo quedó
    // listo para retirar), no por cantidad.
    let detalle = [];
    const productId = Number(req.query.productId);
    if (Number.isFinite(productId) && productId > 0) {
      const orden = String(req.query.orden || "").toLowerCase() === "fecha_asc"
        ? `${FECHA_CMP} ASC, d.pedido_id ASC`
        : `${FECHA_CMP} DESC, d.pedido_id DESC`;

      detalle = db.prepare(`
        SELECT d.pedido_id AS pedidoId, d.servicio_id AS servicioId, d.rol AS rol,
               d.empleado_id AS empleadoId, i.cantidad AS cantidad,
               COALESCE(i.cantidad_inicial, i.cantidad) AS cantidadInicial,
               i.subtotal AS subtotal,
               COALESCE(i.fecha_despacho, d.fecha_despacho) AS fechaDespacho,
               i.numero AS entrega
        ${FROM} ${where} AND i.producto_id = @productId
        ORDER BY ${orden}
      `).all({ ...params, productId }).map((r) => {
        const cantidad = Number(r.cantidad || 0);
        const inicial = Number(r.cantidadInicial || 0);
        return {
          pedidoId: r.pedidoId,
          numero: pad7(r.pedidoId),
          // Número de entrega: 1 es el despacho original, 2+ son pendientes
          // entregados después sobre el mismo remito.
          entrega: Number(r.entrega || 1),
          servicio: r.servicioId ? (getServiceNameById(r.servicioId) || `Servicio ${r.servicioId}`) : null,
          rol: r.rol || null,
          solicitante: r.empleadoId ? (getEmployeeDisplayName(r.empleadoId) || null) : null,
          cantidad,
          // Lo que se había registrado al despachar, si después se corrigió.
          cantidadInicial: inicial,
          corregido: inicial !== cantidad,
          subtotal: Number(r.subtotal || 0),
          retiradoAr: r.fechaDespacho ? fmtAr(r.fechaDespacho) : null,
        };
      });
    }

    res.json({
      ok: true,
      periodo: { desde: desde || null, hasta: hasta || null },
      totales: {
        articulos: articulos.length,
        unidades: articulos.reduce((a, x) => a + x.unidades, 0),
        pedidos: db.prepare(`SELECT COUNT(DISTINCT d.pedido_id) AS n ${FROM} ${where}`).get(params).n,
      },
      articulos,
      detalle,
    });
  } catch (e) {
    console.error("[deposito/despachos]", e?.message || e);
    res.status(500).json({ error: "No se pudieron cargar los despachos" });
  }
});

// BUSCAR PRODUCTOS del catálogo (para agregar insumos en revisión). A diferencia
// de /catalog/products, NO filtra por visibilidad de rol: el depósito maneja el
// stock, así que ve todo el catálogo de su empresa.
router.get("/productos", mustWarehouse, (req, res) => {
  try {
    const empresaId = req.user?.empresaId ?? 1;
    const q = String(req.query.q || "").trim();
    if (q.length < 2) return res.json([]);

    const sch = discoverCatalogSchema();
    if (!sch.ok) return res.json([]);
    const { products } = sch.tables;
    const { prodId, prodName, prodPrice, prodCode, prodStock } = sch.cols;

    const cols = db.prepare(`PRAGMA table_info(${products})`).all().map(c => c.name.toLowerCase());
    const where = ["COALESCE(is_active,1) = 1"];
    const params = [];
    if (cols.includes("empresa_id")) { where.push("empresa_id = ?"); params.push(Number(empresaId)); }
    // Sin acentos y sin importar mayúsculas, igual que el resto de la app.
    const like = `%${normalizarBusqueda(q)}%`;
    if (prodCode) {
      where.push(`(${sinAcentosSql(prodName)} LIKE ? OR ${sinAcentosSql(prodCode)} LIKE ?)`);
      params.push(like, like);
    } else {
      where.push(`${sinAcentosSql(prodName)} LIKE ?`);
      params.push(like);
    }

    const rows = db.prepare(`
      SELECT ${prodId} AS id, ${prodName} AS name,
             ${prodCode ? `${prodCode}` : "''"} AS code,
             ${prodPrice ? `${prodPrice}` : "0"} AS price,
             ${prodStock ? `COALESCE(${prodStock},0)` : "0"} AS stock
      FROM ${products}
      WHERE ${where.join(" AND ")}
      ORDER BY ${prodName} COLLATE NOCASE
      LIMIT 15
    `).all(...params);
    res.json(rows);
  } catch (e) {
    console.error("[deposito/productos]", e?.message || e);
    res.json([]);
  }
});

/* ===== Revisión del depósito: editar ítems y confirmar ===== */
// Van antes de /:id/:action para que Express no los tome como action.

// Verifica que el pedido exista, sea de la empresa y todavía sea editable. Un
// pedido de supervisor es editable mientras NO esté retirado (retiro_at nulo).
// Los administrativos descuentan stock al crearse, así que no se editan por acá
// (editarlos desincronizaría su stock).
function pedidoEditable(id, empresaId) {
  const p = db.prepare(
    `SELECT PedidoID, empresa_id, Status, Rol, retiro_at, contabilizado_at FROM Pedidos WHERE PedidoID = ?`
  ).get(id);
  if (!p) return { error: 404 };
  if (p.empresa_id != null && Number(p.empresa_id) !== Number(empresaId)) return { error: 404 };
  // Editable en cualquier etapa, incluso ya retirado: el depósito necesita poder
  // corregir errores detectados después. Si el pedido ya descontó stock, el
  // endpoint ajusta la diferencia con applyOrderStockDelta. La conciliación NO
  // cambia: usa la foto tomada al marcarlo listo para retirar.
  return { ok: true, pedido: p };
}

// REEMPLAZAR ÍTEMS de un pedido en revisión (agregar/quitar/cambiar cantidad/producto).
router.put("/orders/:id/items", mustWarehouse, (req, res) => {
  try {
    const id = Number(req.params.id);
    const empresaId = req.user?.empresaId ?? 1;
    const chk = pedidoEditable(id, empresaId);
    if (chk.error === 404) return res.status(404).json({ error: "Pedido no encontrado" });
    if (chk.error === 409) return res.status(409).json({ error: "El pedido ya fue retirado y no se puede editar" });

    const nuevos = Array.isArray(req.body?.items) ? req.body.items : null;
    if (!nuevos || !nuevos.length) return res.status(400).json({ error: "Enviá al menos un insumo" });

    const sch = discoverCatalogSchema();
    if (!sch.ok) return res.status(500).json({ error: sch.reason });
    const { products } = sch.tables;
    const { prodId, prodName, prodPrice, prodCode } = sch.cols;

    const lookup = db.prepare(`
      SELECT ${prodName} AS name, ${prodPrice ? prodPrice : "0"} AS price${prodCode ? `, ${prodCode} AS code` : ", '' AS code"}
      FROM ${products} WHERE ${prodId} = ? LIMIT 1
    `);

    // Validar y normalizar los ítems entrantes.
    const filas = [];
    let total = 0;
    for (const it of nuevos) {
      const pid = Number(it.productId ?? it.ProductoID ?? it.pid);
      const cantidad = Math.trunc(Number(it.cantidad ?? it.qty ?? 0));
      if (!Number.isFinite(pid) || pid <= 0) return res.status(400).json({ error: "Producto inválido" });
      if (!Number.isFinite(cantidad) || cantidad <= 0) return res.status(400).json({ error: "Cantidad inválida" });
      const row = lookup.get(pid);
      if (!row) return res.status(400).json({ error: `Producto inexistente (id ${pid})` });
      // Cuánto de esa línea NO se despacha ahora y queda esperando stock.
      const pendiente = Math.min(cantidad, Math.max(0, Math.trunc(Number(it.pendiente ?? 0))));
      const precio = Number(row.price || 0);
      const subtotal = precio * cantidad;
      total += subtotal;
      filas.push({ pid, name: row.name, precio, cantidad, pendiente, subtotal, code: row.code || "" });
    }

    // Primero se corrige el pedido y DESPUÉS se carga la devolución. Si se hace
    // al revés y se corrige para abajo un insumo que ya volvió, el stock se
    // sumaría dos veces (una por la devolución y otra por la corrección), así
    // que acá se frena y se explica qué hacer.
    const yaDevuelto = new Map(
      db.prepare(`SELECT producto_id AS pid, COALESCE(SUM(cantidad),0) AS dev
                  FROM devoluciones
                  WHERE pedido_id = ? AND LOWER(COALESCE(estado,'')) = 'aprobada'
                  GROUP BY producto_id`).all(id).map((r) => [String(r.pid), Number(r.dev)])
    );
    if (yaDevuelto.size) {
      const entregaNueva = new Map();
      for (const f of filas) entregaNueva.set(String(f.pid), (entregaNueva.get(String(f.pid)) || 0) + (f.cantidad - f.pendiente));
      for (const [pid, dev] of yaDevuelto) {
        const queda = entregaNueva.get(pid) || 0;
        if (queda < dev) {
          const nombre = db.prepare(`SELECT ProductName AS n FROM Productos WHERE CAST(ProductID AS TEXT) = CAST(? AS TEXT)`).get(pid)?.n || `insumo ${pid}`;
          return res.status(409).json({
            error: `De ${nombre} ya se devolvieron ${dev} unidades, así que no se puede dejar la entrega en ${queda}. `
              + `Corregí primero la devolución, o dejá al menos ${dev}.`,
            insumo: nombre, devuelto: dev, entregaNueva: queda,
          });
        }
      }
    }

    // Si el pedido YA descontó stock (administrativos, que descuentan al crearse,
    // o supervisores ya retirados), hay que ajustar la DIFERENCIA: devolver lo
    // que se saca y descontar lo que se agrega. Si no alcanza, no se guarda nada.
    const yaDescontado = chk.pedido?.contabilizado_at != null
      && String(chk.pedido.contabilizado_at).trim() !== "";

    // ¿El pedido ya se despachó (se marcó listo para retirar)? Si es así, esta
    // edición es una CORRECCIÓN de lo que realmente salió: se aplica aunque el
    // stock no alcance (el material ya salió) y se regraba la foto.
    const yaDespachado = !!db.prepare(`SELECT 1 FROM pedido_despacho WHERE pedido_id = ?`).get(id);
    let descubierto = null;

    if (yaDescontado) {
      // El stock sólo refleja lo ENTREGADO: se compara cantidad menos pendiente
      // de los dos lados, así marcar algo como pendiente devuelve ese stock.
      const previos = db.prepare(
        `SELECT ProductoID AS pid,
                COALESCE(SUM(Cantidad),0) - COALESCE(SUM(cantidad_pendiente),0) AS cant,
                MAX(Nombre) AS nombre
         FROM PedidoItems WHERE PedidoID = ? GROUP BY ProductoID`
      ).all(id);
      const antes = new Map(previos.map((r) => [Number(r.pid), { cant: Number(r.cant || 0), nombre: r.nombre }]));
      const ahora = new Map();
      for (const f of filas) ahora.set(f.pid, (ahora.get(f.pid) || 0) + (f.cantidad - f.pendiente));

      const deltas = [];
      for (const [pid, info] of antes) {
        const nueva = ahora.get(pid) || 0;
        if (nueva !== info.cant) deltas.push({ productId: pid, delta: nueva - info.cant, nombre: info.nombre });
      }
      for (const [pid, cant] of ahora) {
        if (!antes.has(pid)) deltas.push({ productId: pid, delta: cant, nombre: filas.find((f) => f.pid === pid)?.name });
      }

      const r = applyOrderStockDelta(id, deltas, { permitirNegativo: yaDespachado });
      if (!r.ok) {
        if (r.faltantes) {
          return res.status(400).json({
            error: "No hay stock suficiente para aumentar esas cantidades",
            faltantes: r.faltantes,
          });
        }
        return res.status(400).json({ error: r.error || "No se pudo ajustar el stock" });
      }
      descubierto = r.descubierto || null;
    }

    const tx = db.transaction(() => {
      // Lo que pidió el supervisor no se pierde al editar: se conserva por
      // producto. Un insumo que agrega el depósito no fue pedido, así que su
      // original es 0 y queda registrado como agregado.
      const originales = new Map(
        db.prepare(`SELECT ProductoID AS pid, COALESCE(SUM(COALESCE(cantidad_original, Cantidad)),0) AS orig
                    FROM PedidoItems WHERE PedidoID = ? GROUP BY ProductoID`)
          .all(id).map((r) => [Number(r.pid), Number(r.orig)])
      );

      db.prepare(`DELETE FROM PedidoItems WHERE PedidoID = ?`).run(id);
      const ins = db.prepare(`INSERT INTO PedidoItems (PedidoID, ProductoID, Nombre, Precio, Cantidad, Subtotal, Codigo, cantidad_pendiente, cantidad_original) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      for (const f of filas) {
        ins.run(id, f.pid, f.name, f.precio, f.cantidad, f.subtotal, f.code, f.pendiente,
          originales.has(f.pid) ? originales.get(f.pid) : 0);
      }
      db.prepare(`UPDATE Pedidos SET Total = ? WHERE PedidoID = ?`).run(total, id);
    });
    tx();

    // La corrección de un pedido ya despachado es lo que realmente salió:
    // se regraba la foto (conservando la fecha y la cantidad original).
    if (yaDespachado) {
      try { snapshotDespacho(id); }
      catch (e) { console.warn("[deposito] resnapshot:", e?.message || e); }

    }

    // Si al corregir un pedido ya despachado quedó algo pendiente, arranca su
    // recorrido acá mismo. Antes esto sólo pasaba al marcar "listo para
    // retirar": si el depósito dejaba pendientes editando un pedido YA
    // despachado, las unidades quedaban guardadas pero sin tarjeta, o sea
    // invisibles para todos. Se mira el estado del pedido y no la foto, que
    // puede faltar en pedidos viejos.
    const yaCerrado = String(chk.pedido?.Status || "").toLowerCase() === "closed"
      || !!String(chk.pedido?.retiro_at || "").trim();
    if (yaCerrado) {
      try {
        const pend = db.prepare(
          `SELECT COALESCE(SUM(cantidad_pendiente),0) AS n FROM PedidoItems WHERE PedidoID = ?`
        ).get(id).n;
        if (Number(pend) > 0) {
          db.prepare(
            `UPDATE Pedidos SET pendiente_status = 'open'
             WHERE PedidoID = ? AND COALESCE(NULLIF(TRIM(pendiente_status),''), '') = ''`
          ).run(id);
        }
      } catch (e) { console.warn("[deposito] pendiente tras corregir:", e?.message || e); }
    }

    res.json({
      ok: true, total, items: filas.length,
      stockAjustado: yaDescontado,
      conciliacionActualizada: yaDespachado,
      descubierto,
    });
  } catch (e) {
    console.error("[deposito/items]", e?.message || e);
    res.status(500).json({ error: "No se pudieron guardar los cambios" });
  }
});

// CONFIRMAR un pedido en revisión: lo saca de "Por confirmar" y lo pasa a la
// cola de trabajo del depósito (Pendientes). NO descuenta stock: el stock recién
// se descuenta al marcar el pedido como retirado. El pedido sigue editable.
router.post("/orders/:id/confirm", mustWarehouse, (req, res) => {
  try {
    const id = Number(req.params.id);
    const empresaId = req.user?.empresaId ?? 1;
    const p = db.prepare(`SELECT PedidoID, empresa_id, Status FROM Pedidos WHERE PedidoID = ?`).get(id);
    if (!p || (p.empresa_id != null && Number(p.empresa_id) !== Number(empresaId))) {
      return res.status(404).json({ error: "Pedido no encontrado" });
    }
    if (String(p.Status || "").toLowerCase() !== "revision_deposito") {
      return res.status(409).json({ error: "El pedido ya no está en revisión" });
    }

    ensureStatusColumn();
    db.prepare(`UPDATE Pedidos SET Status = 'open' WHERE PedidoID = ?`).run(id);
    res.json({ ok: true, id });
  } catch (e) {
    console.error("[deposito/confirm]", e?.message || e);
    res.status(500).json({ error: "No se pudo confirmar el pedido" });
  }
});

// REGISTRAR RETIRO — antes de /:id/:action para que Express no lo capture como action="pickup"
router.put("/orders/:id/pickup", mustWarehouse, (req, res) => {
  const id = req.params.id;
  try {
    ensureTimestampColumns();

    const cols = db.prepare("PRAGMA table_info(Pedidos)").all().map(c => c.name.toLowerCase());
    const idInfo = db.prepare("PRAGMA table_info(Pedidos)").all()
      .find(c => ["pedidoid", "id", "idpedido"].includes(c.name.toLowerCase()));
    const idCol = idInfo ? idInfo.name : "PedidoID";

    if (!cols.includes("retiro_at")) {
      return res.status(500).json({ error: "No se puede registrar el retiro (columna no disponible)" });
    }

    if (cols.includes("empresa_id")) {
      const empresaId = req.user?.empresaId ?? 1;
      const owner = db.prepare(`SELECT empresa_id FROM Pedidos WHERE ${idCol} = ?`).get(id);
      if (!owner || Number(owner.empresa_id) !== Number(empresaId)) return res.status(404).json({ error: "Pedido no encontrado" });
    }

    // Si ya estaba retirado, no repetir nada.
    const yaRetirado = db.prepare(`SELECT retiro_at FROM Pedidos WHERE ${idCol} = ?`).get(id);
    if (!yaRetirado) return res.status(404).json({ error: "Pedido no encontrado" });
    if (yaRetirado.retiro_at != null && String(yaRetirado.retiro_at).trim() !== "") {
      return res.json({ ok: true, alreadyPickedUp: true, retiroAt: yaRetirado.retiro_at });
    }

    // El stock recién se descuenta acá, con el detalle final del remito. Si el
    // pedido todavía no fue contabilizado (supervisor), se valida y descuenta;
    // si falta stock, se bloquea el retiro y se avisa qué insumos no alcanzan.
    const contabilizado = cols.includes("contabilizado_at")
      ? db.prepare(`SELECT contabilizado_at FROM Pedidos WHERE ${idCol} = ?`).get(id)?.contabilizado_at
      : "ya"; // sin columna: asumimos contabilizado (comportamiento viejo)

    const retiroAt = ahoraUtcSql();

    if (contabilizado == null) {
      const disc = applyOrderStockDiscount(Number(id));
      if (!disc.ok) {
        if (disc.faltantes) {
          return res.status(400).json({ error: "Stock insuficiente para retirar", faltantes: disc.faltantes });
        }
        return res.status(400).json({ error: disc.error || "No se pudo registrar el retiro" });
      }
      db.prepare(
        `UPDATE Pedidos SET retiro_at = ?, contabilizado_at = ? WHERE ${idCol} = ?`
      ).run(retiroAt, retiroAt, id);
    } else {
      db.prepare(
        `UPDATE Pedidos SET retiro_at = ? WHERE ${idCol} = ?`
      ).run(retiroAt, id);
    }

    res.json({ ok: true, retiroAt });
  } catch (e) {
    console.error("[deposito] pickup error:", e);
    res.status(500).json({ error: e.message });
  }
});

/* ===================================================================
   Preparación de pedidos con pistola lectora
   ===================================================================
   OJO: todo esto tiene que quedar ARRIBA de router.put("/orders/:id/:action"),
   que es un comodín y se come cualquier PUT de dos segmentos. Si se mueven
   abajo, /orders/5/asignar deja de funcionar y contesta "Sin columnas de
   estado", que no le dice nada a nadie.                                   */

const laEmpresa = (req) => getEmpresaId(req);

/**
 * El operario de picking NO es del depósito.
 *
 * Todos los endpoints de este archivo comparten mustWarehouse, que habilita
 * borrar pedidos, mover stock y cargar devoluciones. Darle eso a un operario
 * para que pueda preparar sería regalarle media aplicación. Por eso las rutas
 * de preparación tienen su propio guardia: depósito y admin siguen entrando,
 * y además entra quien tenga rol Picking, pero SOLO acá.
 */
function requireDepositoOPicking(req, res, next) {
  try {
    if (!req.user?.id) return res.status(401).json({ ok: false, error: "No autenticado" });
    const roles = (req.user.roles || getUserRoles(req.user.id) || []).map((r) => String(r).toLowerCase());
    if (roles.includes("deposito") || roles.includes("admin")) return next();
    if (roles.includes("picking")) { req.esOperario = true; return next(); }
    return res.status(403).json({ ok: false, error: "Sin permiso" });
  } catch { return res.status(403).json({ ok: false, error: "Error permisos" }); }
}
const mustPicking = [requireAuth, requireDepositoOPicking];

/**
 * A quién le corresponde ver esta cola.
 * El operario ve lo suyo y nada más, sin poder pedir lo de otro por la URL.
 */
const preparadorDelPedido = (req) =>
  req.esOperario ? req.user.id : (req.query?.preparadorId ?? null);

router.get("/preparadores", mustPicking, (req, res) => {
  try {
    res.json({ preparadores: picking.listarPreparadores(db, laEmpresa(req)) });
  } catch (e) {
    console.error("[picking] listar preparadores:", e);
    res.status(500).json({ error: "No se pudo leer la lista de preparadores" });
  }
});

/** Los pendientes sin dueño, para que el jefe los reparta. */
router.get("/preparacion/asignables", mustWarehouse, (req, res) => {
  try {
    const pedidos = picking.pendientesParaAsignar(db, laEmpresa(req));
    for (const p of pedidos) {
      p.servicio = p.servicioId ? getServiceNameById(p.servicioId) : null;
    }
    res.json({ pedidos });
  } catch (e) {
    console.error("[picking] asignables:", e);
    res.status(500).json({ error: "No se pudieron leer los pedidos pendientes" });
  }
});

/** La cola: lo asignado. El jefe ve todo; el operario, sólo lo suyo. */
router.get("/preparacion", mustPicking, (req, res) => {
  try {
    const pedidos = picking.pedidosAsignados(db, {
      empresaId: laEmpresa(req),
      preparadorId: preparadorDelPedido(req),
    });
    for (const p of pedidos) {
      p.servicio = p.servicioId ? getServiceNameById(p.servicioId) : null;
    }
    res.json({ pedidos });
  } catch (e) {
    console.error("[picking] cola:", e);
    res.status(500).json({ error: "No se pudo leer la cola de preparación" });
  }
});

router.put("/orders/:id/asignar", mustWarehouse, (req, res) => {
  try {
    const r = picking.asignar(db, {
      pedidoId: req.params.id,
      preparadorId: req.body?.preparadorId,
      empresaId: laEmpresa(req),
      ahora: ahoraUtcSql(),
    });
    if (!r.ok) return res.status(400).json(r);
    res.json(r);
  } catch (e) {
    console.error("[picking] asignar:", e);
    res.status(500).json({ error: "No se pudo asignar" });
  }
});

router.put("/orders/:id/desasignar", mustWarehouse, (req, res) => {
  try {
    const r = picking.desasignar(db, { pedidoId: req.params.id, empresaId: laEmpresa(req) });
    if (!r.ok) return res.status(404).json(r);
    res.json(r);
  } catch (e) {
    console.error("[picking] desasignar:", e);
    res.status(500).json({ error: "No se pudo desasignar" });
  }
});

/**
 * El operario sólo puede meter mano en los pedidos que le asignaron. Si no,
 * con cambiar el número en la URL prepararía el de cualquiera.
 */
// shortcut: apagado a pedido del usuario (16/11/2026) mientras arrancan sin
// pistola: el operario carga cualquier insumo sin escanearlo antes. Para
// volver a exigirlo, true acá Y en PreparacionDeposito.jsx.
const EXIGIR_ESCANEO = false;

/** Al despachar: libera el picking y deja anotado quién lo preparó. */
function anotarYLiberarPicking(req, pedidoId) {
  const preparadorId = picking.liberarAlDespachar(db, pedidoId);
  if (!preparadorId) return;
  audit({
    empresaId: getEmpresaId(req),
    usuario: req.user?.username || req.user?.email || null,
    accion: "picking_despachado",
    entidad: "pedido",
    entidadId: pedidoId,
    detalle: JSON.stringify({ preparadorId }),
  });
}

// Pasa cuando el jefe le saca el pedido mientras lo tenía abierto.
const NO_ES_TUYO = "Este pedido ya no está asignado a vos. Volvé a la lista.";

function noEsSuyo(req, pedidoId) {
  if (!req.esOperario) return false;
  const dueno = db.prepare(`SELECT preparador_id FROM Pedidos WHERE PedidoID = ?`).get(Number(pedidoId));
  return Number(dueno?.preparador_id) !== Number(req.user.id);
}

/** Lo que ve el preparador con el pedido abierto. */
router.get("/orders/:id/picking", mustPicking, (req, res) => {
  try {
    const id = Number(req.params.id);
    if (noEsSuyo(req, id)) return res.status(404).json({ error: NO_ES_TUYO });

    const pedido = db.prepare(
      `SELECT p.PedidoID AS id, p.Status AS status, p.ServicioID AS servicioId,
              p.preparador_id AS preparadorId,
              NULLIF(TRIM(COALESCE(e.Nombre,'') || ' ' || COALESCE(e.Apellido,'')), '') AS preparador,
              e.username AS preparadorUsuario,
              p.preparacion_terminada_at AS terminadaAt
         FROM Pedidos p LEFT JOIN Empleados e ON e.EmpleadosID = p.preparador_id
        WHERE p.PedidoID = ? AND p.empresa_id = ? AND p.deleted_at IS NULL`
    ).get(id, laEmpresa(req));
    if (!pedido) return res.status(404).json({ error: "Pedido no encontrado" });

    pedido.preparador = pedido.preparador || pedido.preparadorUsuario;
    pedido.servicio = pedido.servicioId ? getServiceNameById(pedido.servicioId) : null;
    res.json({ pedido, lineas: picking.lineasDePicking(db, id), avance: picking.avance(db, id) });
  } catch (e) {
    console.error("[picking] detalle:", e);
    res.status(500).json({ error: "No se pudo abrir el pedido" });
  }
});

/** Un disparo de la pistola. */
router.post("/orders/:id/picking/escanear", mustPicking, (req, res) => {
  try {
    const id = Number(req.params.id);
    if (noEsSuyo(req, id)) return res.status(404).json({ error: NO_ES_TUYO });
    const r = picking.escanear(db, {
      pedidoId: id, codigoBarra: req.body?.codigoBarra, empresaId: laEmpresa(req), ahora: ahoraUtcSql(),
    });
    // Un escaneo fallido no es un error del sistema: es parte del trabajo.
    // Va con 200 y el motivo, para que la pantalla muestre el cartel y siga.
    res.json({ ...r, avance: picking.avance(db, id) });
  } catch (e) {
    console.error("[picking] escanear:", e);
    res.status(500).json({ error: "No se pudo registrar el escaneo" });
  }
});

/** Carga a mano: "Completar", bultos y correcciones a la baja. */
router.put("/orders/:id/picking", mustPicking, (req, res) => {
  try {
    const id = Number(req.params.id);
    if (noEsSuyo(req, id)) return res.status(404).json({ error: NO_ES_TUYO });
    const r = picking.cargarManual(db, {
      pedidoId: id, empresaId: laEmpresa(req), items: req.body?.items ?? [],
      // El operario sube cantidades sólo de lo que escaneó; el jefe, libre.
      exigirEscaneo: EXIGIR_ESCANEO && !!req.esOperario,
    });
    res.json({ ...r, lineas: picking.lineasDePicking(db, id), avance: picking.avance(db, id) });
  } catch (e) {
    console.error("[picking] carga manual:", e);
    res.status(500).json({ error: "No se pudo guardar" });
  }
});

/** "Terminé". No cierra el pedido: eso lo sigue haciendo el jefe. */
router.put("/orders/:id/picking/terminar", mustPicking, (req, res) => {
  try {
    if (noEsSuyo(req, req.params.id)) return res.status(404).json({ error: NO_ES_TUYO });
    const r = picking.terminar(db, {
      pedidoId: req.params.id, empresaId: laEmpresa(req), ahora: ahoraUtcSql(),
    });
    if (!r.ok) return res.status(400).json(r);
    res.json(r);
  } catch (e) {
    console.error("[picking] terminar:", e);
    res.status(500).json({ error: "No se pudo marcar como terminado" });
  }
});

/** El jefe lo devuelve al preparador. */
router.put("/orders/:id/picking/reabrir", mustWarehouse, (req, res) => {
  try {
    const r = picking.reabrir(db, { pedidoId: req.params.id, empresaId: laEmpresa(req) });
    if (!r.ok) return res.status(404).json(r);
    res.json(r);
  } catch (e) {
    console.error("[picking] reabrir:", e);
    res.status(500).json({ error: "No se pudo devolver el pedido" });
  }
});

// ACTUALIZAR ESTADO — cierre dispara email al supervisor
router.put("/orders/:id/:action", mustWarehouse, async (req, res) => {
  const id     = req.params.id;
  const action = req.params.action;

  try {
    ensureStatusColumn();
    ensureTimestampColumns();

    const cols = db.prepare("PRAGMA table_info(Pedidos)").all().map(c => c.name.toLowerCase());
    const idInfo = db.prepare("PRAGMA table_info(Pedidos)").all()
      .find(c => ["pedidoid", "id", "idpedido"].includes(c.name.toLowerCase()));
    const idCol = idInfo ? idInfo.name : "PedidoID";

    let sets = [], params = [];
    const add = (keys, val) => {
      const real = cols.find(c => keys.includes(c));
      if (real) { sets.push(`${real} = ?`); params.push(val); }
    };

    let closedAt = null;
    let ventana = null;
    const sinVentana = () => { add(["retiro_fecha"], null); add(["retiro_hora_desde"], null); add(["retiro_hora_hasta"], null); };

    if (action === "prepare" || action.includes("prepar")) {
      add(["status"], "preparing"); add(["estado"], "preparacion");
      add(["isclosed", "cerrado"], 0); add(["closedat"], null);
      sinVentana();
    } else if (action === "close") {
      // Sin día y horario de retiro no se cierra: es lo que va en el mail.
      try { ventana = leerVentana(req.body); } catch (e) { return res.status(400).json({ error: e.message }); }
      closedAt = ahoraUtcSql();
      add(["status"], "closed"); add(["estado"], "cerrado");
      add(["isclosed", "cerrado"], 1); add(["closedat"], closedAt);
      add(["retiro_fecha"], ventana.fecha); add(["retiro_hora_desde"], ventana.desde); add(["retiro_hora_hasta"], ventana.hasta);
    } else if (action === "reopen") {
      add(["status"], "open"); add(["estado"], "abierto");
      add(["isclosed", "cerrado"], 0); add(["closedat"], null);
      add(["retiro_at"], null);
      sinVentana();
    }


    if (!sets.length) return res.status(500).json({ error: "Sin columnas de estado" });

    if (cols.includes("empresa_id")) {
      const empresaId = req.user?.empresaId ?? 1;
      const owner = db.prepare(`SELECT empresa_id FROM Pedidos WHERE ${idCol} = ?`).get(id);
      if (!owner || Number(owner.empresa_id) !== Number(empresaId)) return res.status(404).json({ error: "Pedido no encontrado" });
    }

    params.push(id);
    const r = db.prepare(`UPDATE Pedidos SET ${sets.join(", ")} WHERE ${idCol} = ?`).run(...params);
    if (r.changes === 0) return res.status(404).json({ error: "Pedido no encontrado" });

    // Al volver atrás, el pedido vuelve a ser uno solo: la tarjeta de pendiente
    // se reabsorbe. Si no, el pedido y su pendiente aparecían los dos en la
    // misma solapa y parecía duplicado. Las cantidades pendientes se conservan
    // (siguen marcadas en el editor); lo que se cancela es el circuito aparte.
    const vuelveAtras = action === "reopen" || action === "prepare" || action.includes("prepar");
    if (vuelveAtras) {
      try {
        const prev = db.prepare(
          `SELECT pendiente_status, pendiente_closedat FROM Pedidos WHERE PedidoID = ?`
        ).get(id);
        if (prev && String(prev.pendiente_status || "").trim()) {
          // Si el pendiente ya se había marcado listo para retirar, ese
          // movimiento se deshace: se borra del control de despachos.
          if (String(prev.pendiente_status).toLowerCase() === "closed") {
            db.prepare(`DELETE FROM pedido_despacho_items WHERE pedido_id = ? AND numero > 1`).run(id);
          }
          db.prepare(
            `UPDATE Pedidos SET pendiente_status = NULL, pendiente_closedat = NULL, pendiente_retiro_at = NULL
             WHERE PedidoID = ?`
          ).run(id);
        }
      } catch (e) { console.warn("[deposito] reabsorber pendiente:", e?.message || e); }
    }

    if (action === "close") {
      // Foto del despacho: el detalle exacto de este momento, que es el que
      // quedó como movimiento en Flexxus. La conciliación lee de acá.
      try { snapshotDespacho(id); }
      catch (e) { console.warn("[deposito] snapshotDespacho:", e?.message || e); }

      // El picking de este despacho terminó: se libera, y si quedó pendiente
      // vuelve a la lista para asignar. Quién lo preparó queda en auditoría.
      try { anotarYLiberarPicking(req, id); }
      catch (e) { console.warn("[deposito] liberar picking:", e?.message || e); }

      // Si el pedido se despachó incompleto, lo que quedó arranca su propio
      // recorrido en la solapa Pendientes, con el mismo remito.
      try {
        const pend = db.prepare(
          `SELECT COALESCE(SUM(cantidad_pendiente),0) AS n FROM PedidoItems WHERE PedidoID = ?`
        ).get(id).n;
        if (Number(pend) > 0) {
          db.prepare(
            `UPDATE Pedidos SET pendiente_status = 'open'
             WHERE PedidoID = ? AND COALESCE(NULLIF(TRIM(pendiente_status),''), '') = ''`
          ).run(id);
        }
      } catch (e) { console.warn("[deposito] inicio pendiente:", e?.message || e); }

      try {
        const ped = db.prepare(`SELECT EmpleadoID, empresa_id FROM Pedidos WHERE ${idCol} = ?`).get(id);
        if (ped?.EmpleadoID) {
          db.prepare(
            "INSERT INTO notifications (empresa_id, empleado_id, tipo, titulo, cuerpo, link) VALUES (?, ?, 'pedido_listo', ?, ?, ?)"
          ).run(ped.empresa_id ?? null, ped.EmpleadoID, `Pedido #${String(id).padStart(7,"0")} listo para retiro`,
            `Tu pedido fue preparado y está listo para retirar desde el ${textoVentana(ventana)}.`, "/app/supervisor/mis-pedidos");
        }
      } catch (e) { console.warn("[notif] close:", e?.message); }

      // Además del aviso in-app, mandar el mail SOLO al supervisor del pedido.
      // No bloquea la respuesta (se envía en segundo plano).
      notifyOrderReady(id, closedAt, ventana).catch((e) => console.warn("[deposito] notifyOrderReady:", e?.message || e));
    }
    res.json({ ok: true, id });
  } catch (e) {
    console.error("[deposito] action error:", e);
    res.status(500).json({ error: e.message });
  }
});

// Compatibilidad de rutas antiguas
router.put("/orders/prepare/:id", mustWarehouse, (req, res) => { req.params.action = "prepare"; router.handle(req, res); });
router.put("/orders/close/:id",   mustWarehouse, (req, res) => { req.params.action = "close";   router.handle(req, res); });
router.put("/orders/reopen/:id",  mustWarehouse, (req, res) => { req.params.action = "reopen";  router.handle(req, res); });

/* ========================= Analytics ========================= */

// Stock crítico medido en MESES DE COBERTURA, no en unidades sueltas.
//
// Mirar el stock a secas no sirve: 28.150 bolsas negras parecen muchas y son
// menos de dos meses, mientras 50 mopas pueden ser medio año. Lo que la app sí
// sabe con certeza es cuánto se consume, porque son sus propios pedidos.
//
// Se mide sobre el neto (lo devuelto no se consumió) de los últimos 90 días.
router.get("/stock-critico", mustWarehouse, (req, res) => {
  try {
    const meses = Math.max(0.1, Number(req.query.meses) || 2);
    const empresaId = getEmpresaId(req);

    const { items, sinConsumo } = stockCritico(empresaId, meses);

    res.json({
      meses,
      items,
      resumen: {
        total: items.length,
        sinStock: items.filter((x) => x.stock <= 0).length,
        dudosos: items.filter((x) => x.dudoso).length,
        sinConsumo,
      },
    });
  } catch (e) {
    console.error("[deposito] /stock-critico error", e);
    res.status(500).json({ error: "No se pudo calcular la cobertura de stock" });
  }
});

router.get("/overview", mustWarehouse, (req, res) => {
  try {
    const threshold = Number.isNaN(Number(req.query.threshold)) ? 0 : Number(req.query.threshold);
    const sch = discoverCatalogSchema();
    if (!sch.ok) return res.json({ top: [], low: [] });

    const { products } = sch.tables;
    const { prodId, prodName, prodStock, prodCode } = sch.cols;

    if (!prodStock) return res.json({ top: [], low: [] });

    const empresaId = getEmpresaId(req);
    const prodCols = db.prepare(`PRAGMA table_info(${products})`).all().map(c => c.name.toLowerCase());
    const empresaFilter = prodCols.includes("empresa_id") ? `AND empresa_id = @empresaId` : "";

    const sql = `
      SELECT ${prodId}   AS productId,
             ${prodName} AS name,
             ${prodCode ? prodCode : "NULL"} AS code,
             ${prodStock} AS stock
        FROM ${products}
       WHERE ${prodStock} IS NOT NULL
         AND CAST(${prodStock} AS REAL) <= CAST(@threshold AS REAL)
         ${empresaFilter}
       ORDER BY CAST(${prodStock} AS REAL) ASC,
                ${prodName} COLLATE NOCASE
       LIMIT 500
    `;

    const low = db
      .prepare(sql)
      .all({ threshold, empresaId })
      .map(row => ({
        ...row,
        stock: Number(row.stock ?? 0),
        code: row.code ? String(row.code).trim() : "",
      }));

    return res.json({ top: [], low });
  } catch (e) {
    console.error("[deposito] /overview error", e);
    return res.json({ top: [], low: [] });
  }
});

router.get("/top-consumidos", mustWarehouse, (_req, res) => res.json({ rows: [] }));

router.get("/low-stock", mustWarehouse, (req, res) => {
  req.url = "/overview";
  return router.handle(req, res);
});

router.get("/consumo-desde-ultimo-ingreso/:productId", mustWarehouse, (req, res) => {
  const productId = req.params.productId;
  try {
    const { incoming, nextEta } = getFutureIncomingForProduct(productId);
    res.json({ productId, consumido: null, last_ingreso: null, incoming_total: incoming, next_eta: nextEta });
  } catch (e) {
    console.error("[deposito] consumo-desde-ultimo-ingreso", e);
    res.json({ productId, consumido: null, last_ingreso: null, incoming_total: null, next_eta: null });
  }
});
/* === INGRESO DE INSUMOS === */

router.get("/ingresos", mustWarehouse, (req, res) =>{
  try{
    res.json({
      rows: ingresos.listarIngresos({
        empresaId: getEmpresaId(req),
        estado: req.query.estado || null,
        limite: req.query.limite,
      }),
    });
  }catch (e){
    console.error("[deposito] /ingresos error", e);
    res.status(500).json({ error: "No se pudieron listar los ingresos"});
  }
});

router.get("/ingresos/:id", mustWarehouse, (req, res) =>{
  try{
    const ing = ingresos.detalleIngreso({
      empresaId: getEmpresaId(req),
      ingresoId: req.params.id,
    });
    if (!ing) return res.status(404).json({ error: "Ese remito no existe"});
    res.json(ing);
  }catch(e) {
    console.error("[deposito] /ingreso/:id error", e);
    res.status(500).json({ error: "No se pudo abrir el remito"});  }
});

router.post("/ingresos", mustWarehouse, (req, res) => {  try{
    // El body va primero: no puede pisar la empresa ni el usuario de la sesión.
    const id = ingresos.crearRemito({
      ...req.body, empresaId: getEmpresaId(req),
      usuario: req.user?.username || req.user?.email || null,
    });
    res.json({ok: true, id});
  } catch (e){
    res.status(400).json({ error: e?.message || "No se pudo cargar el remito"});
  }
});

router.post("/ingresos/:id/factura", mustWarehouse, (req, res) => {  try {
    const r = ingresos.asociarFactura({
      ...req.body, empresaId: getEmpresaId(req), ingresoId: req.params.id,
      usuario: req.user?.username || req.user?.email || null,
    });
    res.json({ok: true, ...r});
  } catch (e){
    res.status(400).json({ error: e?.message || "No se pudo asosciar la factura", diferencias: e?.diferencias});
  }
});


export default router;