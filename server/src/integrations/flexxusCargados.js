// Qué movimientos ya están cargados en Flexxus, y cuánto hay que corregir su
// stock por lo que todavía no sabe (decidido por el usuario el 01/12/2026).
//
//   stock de la app = stock de Flexxus − (lo que la app descontó − lo ya cargado)
//
// No alcanza con restar los movimientos sin tildar: la app descuenta al retirar
// y el movimiento existe desde que queda listo (se puede cargar antes), y los
// administrativos descuentan al crearse, cuando todavía no hay movimiento.
//
// Todo cuenta desde FLEXXUS_SYNC_CORTE ("2026-12-10 08:00", hora argentina): lo
// anterior se da por conciliado. Sin esa fecha, nada de esto está activo.
import { idsServiciosFueraDeDeposito } from "../db.js";

const EMPRESA = 1; // Flexxus es sólo Kazaro

export function ensureTablasCargados(db) {
  db.exec(`
    -- Foto de lo que se cargó: si el movimiento cambia después, se nota.
    CREATE TABLE IF NOT EXISTS flexxus_cargado (
      clave TEXT NOT NULL, producto_id INTEGER NOT NULL, cantidad INTEGER NOT NULL,
      usuario TEXT, creado_at TEXT DEFAULT (datetime('now')),
      PRIMARY KEY (clave, producto_id)
    );
    -- Lo último que dijo Flexxus y la corrección que se le aplicó.
    CREATE TABLE IF NOT EXISTS flexxus_stock (
      producto_id INTEGER PRIMARY KEY, stock INTEGER NOT NULL, ajuste INTEGER NOT NULL DEFAULT 0
    );
  `);
}

/** Fecha de corte en UTC, como guarda la base. null si no está o no se entiende. */
export function corteUtc(env = process.env) {
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})$/.exec(String(env.FLEXXUS_SYNC_CORTE ?? "").trim());
  const t = m ? Date.parse(`${m[1]}T${m[2]}:00-03:00`) : NaN;
  return Number.isNaN(t) ? null : new Date(t).toISOString().slice(0, 19).replace("T", " ");
}

/** Los servicios que no mueven el stock del central: Río Cuarto, Maralim y los que cuelgan de otro depósito. */
function serviciosAfuera(db) {
  const ids = new Set([...idsServiciosFueraDeDeposito(EMPRESA)].map(Number));
  try {
    for (const s of db.prepare("SELECT service_id FROM warehouse_services").pluck().all()) ids.add(Number(s));
  } catch { /* base sin depósitos */ }
  return ids;
}

/** Por pedido: qué descontó la app y qué dice su movimiento, sólo lo que cuenta desde el corte. */
function pedidosDesde(db, corte) {
  const afuera = serviciosAfuera(db);
  const pedidos = db.prepare(`
    SELECT p.PedidoID AS id, p.ServicioID AS servicio, p.contabilizado_at AS cont,
           LOWER(COALESCE(p.Status,'')) AS estado,
           (SELECT MIN(COALESCE(i.fecha_despacho, d.fecha_despacho)) FROM pedido_despacho_items i
              JOIN pedido_despacho d ON d.pedido_id = i.pedido_id WHERE i.pedido_id = p.PedidoID) AS primero,
           (SELECT MAX(COALESCE(i.fecha_despacho, d.fecha_despacho)) FROM pedido_despacho_items i
              JOIN pedido_despacho d ON d.pedido_id = i.pedido_id WHERE i.pedido_id = p.PedidoID) AS ultimo
      FROM Pedidos p
     WHERE p.empresa_id = ? AND p.deleted_at IS NULL
  `).all(EMPRESA).filter((p) => !afuera.has(Number(p.servicio)));

  const sumar = (filas) => {
    const m = new Map();
    for (const f of filas) if (Number(f.n)) m.set(Number(f.pid), (m.get(Number(f.pid)) ?? 0) + Number(f.n));
    return m;
  };
  const items = db.prepare(
    "SELECT ProductoID AS pid, Cantidad - COALESCE(cantidad_pendiente,0) AS n FROM PedidoItems WHERE PedidoID = ?");
  const despacho = db.prepare(
    `SELECT i.producto_id AS pid, i.cantidad AS n, COALESCE(i.fecha_despacho, d.fecha_despacho) AS f
       FROM pedido_despacho_items i JOIN pedido_despacho d ON d.pedido_id = i.pedido_id WHERE i.pedido_id = ?`);

  const salida = [];
  for (const p of pedidos) {
    const contado = !!String(p.cont ?? "").trim();
    const contadoDespues = contado && p.cont >= corte;
    const movAntes = p.primero && p.primero < corte;
    const abierto = p.estado === "open" || p.estado === "preparing";
    // Descontado antes y despachado antes: ya está conciliado, salvo una entrega nueva.
    const viejo = contado && !contadoDespues && (movAntes || !abierto && !p.primero);
    if (viejo && !(p.ultimo && p.ultimo >= corte)) continue;
    if (!contado && !p.primero) continue;

    const filas = despacho.all(p.id).filter((f) => !viejo || f.f >= corte);
    const movimiento = sumar(filas);
    salida.push({
      id: p.id, movimiento,
      descontado: viejo ? movimiento : contado ? sumar(items.all(p.id)) : new Map(),
    });
  }
  return salida;
}

/** Devoluciones aprobadas desde el corte, por pedido. */
function devolucionesDesde(db, corte) {
  const m = new Map();
  for (const f of db.prepare(`
    SELECT d.pedido_id AS id, d.producto_id AS pid, SUM(d.cantidad) AS n
      FROM devoluciones d JOIN Pedidos p ON p.PedidoID = d.pedido_id
     WHERE d.empresa_id = ? AND LOWER(COALESCE(d.estado,'')) = 'aprobada'
       AND COALESCE(d.fecha_resolucion, d.fecha_solicitud) >= ? AND p.deleted_at IS NULL
     GROUP BY 1, 2`).all(EMPRESA, corte)) {
    if (!m.has(f.id)) m.set(f.id, new Map());
    m.get(f.id).set(Number(f.pid), Number(f.n));
  }
  return m;
}

/** Todos los movimientos que cuentan: clave ("d123" sale, "v123" vuelve) → unidades por insumo. */
function movimientos(db, corte) {
  const m = new Map();
  for (const p of pedidosDesde(db, corte)) if (p.movimiento.size) m.set(`d${p.id}`, p.movimiento);
  for (const [id, u] of devolucionesDesde(db, corte)) m.set(`v${id}`, u);
  return m;
}

function fotos(db) {
  const m = new Map();
  for (const f of db.prepare("SELECT clave, producto_id AS pid, cantidad AS n FROM flexxus_cargado").all()) {
    if (!m.has(f.clave)) m.set(f.clave, new Map());
    m.get(f.clave).set(Number(f.pid), Number(f.n));
  }
  return m;
}

const iguales = (a, b) => a.size === b.size && [...a].every(([k, v]) => b.get(k) === v);

/** clave → "si" | "no" | "cambio" (se cargó, pero después se corrigió el movimiento). */
export function estadosDeCarga(db, corte) {
  const f = fotos(db);
  return new Map([...movimientos(db, corte)].map(([clave, u]) =>
    [clave, !f.has(clave) ? "no" : iguales(f.get(clave), u) ? "si" : "cambio"]));
}

/** Tilda (o destilda) un movimiento. Guarda qué cantidades se cargaron. */
export function marcarCargado(db, corte, clave, cargado, usuario = null) {
  const u = movimientos(db, corte).get(String(clave));
  if (!u) return { ok: false, error: "Ese movimiento no existe o es anterior a la fecha de corte" };
  db.transaction(() => {
    db.prepare("DELETE FROM flexxus_cargado WHERE clave = ?").run(String(clave));
    if (!cargado) return;
    const ins = db.prepare("INSERT INTO flexxus_cargado (clave, producto_id, cantidad, usuario) VALUES (?,?,?,?)");
    for (const [pid, n] of u) ins.run(String(clave), pid, n, usuario);
  })();
  return { ok: true, estado: cargado ? "si" : "no" };
}

/** producto → unidades que hay que restarle al stock que dice Flexxus (puede ser negativo). */
export function ajustesPorProducto(db, corte) {
  const aj = new Map();
  const mas = (pid, n) => aj.set(pid, (aj.get(pid) ?? 0) + n);
  for (const p of pedidosDesde(db, corte)) for (const [pid, n] of p.descontado) mas(pid, n);
  for (const u of devolucionesDesde(db, corte).values()) for (const [pid, n] of u) mas(pid, -n);

  const vigentes = movimientos(db, corte);
  for (const [clave, u] of fotos(db)) {
    if (!vigentes.has(clave)) continue; // pedido borrado: su carga ya no cuenta
    for (const [pid, n] of u) mas(pid, clave[0] === "v" ? n : -n);
  }
  // Los remanentes están en el depósito (Flexxus los cuenta) pero no se piden.
  for (const r of db.prepare(
    "SELECT ProductID AS pid, stock_remanente AS n FROM Productos WHERE empresa_id = ? AND COALESCE(stock_remanente,0) <> 0"
  ).all(EMPRESA)) mas(Number(r.pid), Number(r.n));
  for (const [pid, n] of aj) if (!n) aj.delete(pid);
  return aj;
}
