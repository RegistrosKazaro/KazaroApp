// client/src/pages/MisPedidos.jsx
import { useCallback, useEffect, useMemo, useState } from "react";
import { normalizeText } from "../utils/text";
import { useNavigate, useParams } from "react-router-dom";
import { useCart } from "../hooks/useCart";
import { api } from "../api/client";
import { useAuth } from "../hooks/useAuth";
import { formatMoney } from "../utils/format";
import { msDeFechaDb, formatoFechaHoraAr, diasDesdeFechaDb } from "../utils/fechas";
import { useServiciosConRepetir } from "../hooks/useServiciosConRepetir";
import { descargarRemitoExcel } from "../utils/descargarRemitoExcel";
import "../styles/catalog.css";

const API_BASE_URL = (import.meta?.env && import.meta.env.VITE_API_URL) || "http://localhost:4000";

// Afuera del componente a propósito: el filtro del buscador (un useMemo que
// corre ARRIBA en el componente) la usa. Declarada como const más abajo, al
// escribir un número se la llamaba antes de existir ("Cannot access 'pad7'
// before initialization") y la pantalla quedaba en blanco.
const pad7 = (n) => String(n ?? "").padStart(7, "0");

// La base guarda UTC. Antes esto le agregaba "-03:00" a la fecha, o sea la
// leía como hora argentina, y cada pedido se veía con 3 horas de más.
const formatFecha = formatoFechaHoraAr;
const diasDesde = (raw) => diasDesdeFechaDb(raw);

const money = formatMoney;

const ESTADOS = {
  revision_deposito: "En revisión por depósito",
  open: "Pendiente",
  preparing: "En preparación",
  closed: "Listo para retirar",
  retirado: "Retirado",
};

const PASOS = [
  ["open", "Pendiente"], ["preparing", "En preparación"], ["closed", "Listo"], ["retirado", "Retirado"],
];

function EstadoBadge({ status }) {
  return <span className={`estado estado--${status}`}>{ESTADOS[status] ?? status}</span>;
}

function AlertaBadge({ dias, status }) {
  if (status === "retirado" || status === "closed") return null;
  if (dias < 2) return null;
  return <span className="estado estado--demorado">{Math.floor(dias)}d sin movimiento</span>;
}

/** Por dónde va el pedido. */
function Recorrido({ status }) {
  const actual = PASOS.findIndex(([k]) => k === status);
  return (
    <ol className="recorrido">
      {PASOS.map(([k, nombre], i) => (
        <li key={k} className={i < actual ? "is-hecho" : i === actual ? "is-actual" : ""}
            aria-current={i === actual ? "step" : undefined}>
          <span className="recorrido-punto" aria-hidden="true">{i < actual ? "✓" : i + 1}</span>
          {nombre}
        </li>
      ))}
    </ol>
  );
}

export default function MisPedidos() {
  const { role } = useParams();
  useAuth();
  const { reemplazar } = useCart();
  const nav = useNavigate();
  // Repetir está permitido sólo para algunos servicios (Río Cuarto, 16/11/2026).
  const conRepetir = useServiciosConRepetir();

  /**
   * Repetir un pedido: deja el carrito igual a ese pedido y lleva al carrito.
   * Es un pedido NUEVO —sale con otro número— y el viejo queda intacto.
   */
  const repetir = (o) => {
    if (!o?.items?.length) return;
    const servicio = o.ServicioID
      ? { id: o.ServicioID, name: o.servicioNombre || "" }
      : null;
    reemplazar(o.items, servicio);
    nav(`/app/${role || "supervisor"}/cart`);
  };

  const [orders, setOrders] = useState([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");
  const [expanded, setExpanded] = useState(new Set());
  const [pdfUrl, setPdfUrl] = useState(null);
  const [pdfOrder, setPdfOrder] = useState(null);
  const [pdfLoading, setPdfLoading] = useState(false);
  const [pdfErr, setPdfErr] = useState("");
  const [tabFilter, setTabFilter] = useState("activos");
  // Buscador y antigüedad: con el tiempo se acumulan cientos de pedidos y
  // encontrar el que se quiere devolver se vuelve imposible a fuerza de scroll.
  const [q, setQ] = useState("");
  const [meses, setMeses] = useState(3);

  const load = useCallback(async () => {
    setLoading(true);
    setErr("");
    try {
      const { data } = await api.get("/orders/mis-pedidos");
      setOrders(Array.isArray(data) ? data : []);
    } catch (e) {
      setErr(e?.response?.data?.error || "No se pudieron cargar los pedidos");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  // Los pedidos viejos se ocultan salvo que se pidan expresamente: lo que se
  // devuelve es siempre reciente.
  const enPeriodo = useMemo(() => {
    if (meses <= 0) return orders;
    const corte = new Date();
    corte.setMonth(corte.getMonth() - meses);
    return orders.filter(o => {
      const f = msDeFechaDb(o.fecha);
      return Number.isNaN(f) ? true : f >= corte.getTime();
    });
  }, [orders, meses]);

  const filtered = useMemo(() => {
    const base = enPeriodo.filter(o => (o.status === "retirado") === (tabFilter === "retirados"));

    const t = normalizeText(q);
    if (!t) return base;
    const digitos = t.replace(/\D/g, "");
    return base.filter(o =>
      (digitos && (String(o.id).includes(digitos) || pad7(o.id).includes(digitos)))
      || normalizeText(o.servicioNombre).includes(t)
      || (o.items || []).some(i => normalizeText(i.nombre ?? i.name).includes(t)
        || normalizeText(i.codigo ?? i.code).includes(t)));
  }, [enPeriodo, tabFilter, q]);

  const alertCount = useMemo(() =>
    orders.filter(o => o.status !== "retirado" && o.status !== "closed" && diasDesde(o.fecha) >= 2).length,
  [orders]);

  const listos = orders.filter((o) => o.status === "closed").length;

  const toggleExpand = (id) => {
    setExpanded(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  };

  const fetchPdf = async (id) => {
    setPdfLoading(true);
    setPdfErr("");
    if (pdfUrl) { URL.revokeObjectURL(pdfUrl); setPdfUrl(null); }
    try {
      for (const path of [`/orders/pdf/${id}`, `/admin/orders/pdf/${id}`]) {
        try {
          const res = await api.get(path, { responseType: "blob", headers: { Accept: "application/pdf" } });
          const ct = (res.headers?.["content-type"] || "").toLowerCase();
          if (ct.includes("application/pdf")) { setPdfUrl(URL.createObjectURL(res.data)); return; }
        } catch { /* empty */ }
      }
      const r = await fetch(`${API_BASE_URL.replace(/\/$/, "")}/orders/pdf/${id}`, { headers: { Accept: "application/pdf" }, credentials: "include" });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      setPdfUrl(URL.createObjectURL(await r.blob()));
    } catch (e) {
      setPdfErr(e?.message || "No se pudo cargar el remito");
    } finally {
      setPdfLoading(false);
    }
  };

  const onVerRemito = (o) => {
    setPdfOrder(o);
    fetchPdf(o.id);
  };

  const closePdf = () => {
    setPdfOrder(null);
    setPdfErr("");
    if (pdfUrl) { URL.revokeObjectURL(pdfUrl); setPdfUrl(null); }
  };

  return (
    <div className="catalog mis-pedidos">
      <header className="pantalla-cabecera">
        <div>
          <h2>Mis pedidos</h2>
          <p className="pantalla-sub">
            {filtered.length === 1 ? "1 pedido" : `${filtered.length} pedidos`}
          </p>
        </div>
        {alertCount > 0 && (
          <span className="estado estado--demorado">
            {alertCount} pedido{alertCount !== 1 ? "s" : ""} demorado{alertCount !== 1 ? "s" : ""}
          </span>
        )}
      </header>

      {listos > 0 && (
        <div className="state success" role="status">
          <strong>¡Tenés {listos} pedido{listos !== 1 ? "s" : ""} listo{listos !== 1 ? "s" : ""} para retirar!</strong>{" "}
          Acercate al depósito para retirarlo{listos !== 1 ? "s" : ""}.
        </div>
      )}

      <div className="filtros-pastilla" role="group" aria-label="Estado de los pedidos">
        {[
          { key: "activos", label: "Activos", cantidad: enPeriodo.filter((o) => o.status !== "retirado").length },
          { key: "retirados", label: "Retirados", cantidad: enPeriodo.filter((o) => o.status === "retirado").length },
        ].map((t) => (
          <button
            key={t.key}
            type="button"
            className="pastilla"
            aria-label={t.label}
            aria-pressed={tabFilter === t.key}
            onClick={() => setTabFilter(t.key)}
          >
            <strong>{t.cantidad}</strong> {t.label}
          </button>
        ))}
      </div>

      {/* Buscador y antigüedad */}
      <div className="mp-filtros">
        <input
          type="search" className="input" value={q} onChange={(e) => setQ(e.target.value)}
          placeholder="Buscar por número de pedido, servicio o insumo…" aria-label="Buscar pedidos"
        />
        <label>
          Mostrar
          <select className="select" value={meses} onChange={(e) => setMeses(Number(e.target.value))}>
            <option value={1}>último mes</option>
            <option value={3}>últimos 3 meses</option>
            <option value={6}>últimos 6 meses</option>
            <option value={0}>todos</option>
          </select>
        </label>
      </div>

      {loading && <div className="state">Cargando pedidos…</div>}
      {err && <div className="state error" role="alert">{err}</div>}

      {!loading && !err && filtered.length === 0 && (
        <div className="vacio">
          {q
            ? <span>Ningún pedido coincide con <strong>“{q}”</strong>.</span>
            : meses > 0
              ? <><strong>No tenés pedidos {tabFilter === "activos" ? "activos" : "retirados"} en los últimos {meses === 1 ? "30 días" : `${meses} meses`}.</strong>
                  <span>Cambiá el período a “todos” para ver los más viejos.</span></>
              : <strong>No tenés pedidos {tabFilter === "activos" ? "activos" : "retirados"}.</strong>}
        </div>
      )}

      <div className="mp-lista">
        {filtered.map((o) => {
          const dias = diasDesde(o.fecha);
          const isExpanded = expanded.has(o.id);
          const demorado = o.status !== "retirado" && o.status !== "closed" && dias >= 2;

          return (
            <article key={o.id} className={`tarjeta mp-pedido${demorado ? " is-demorado" : ""}`}>
              <div
                className="mp-cabecera"
                role="button"
                tabIndex={0}
                aria-expanded={isExpanded}
                onClick={() => toggleExpand(o.id)}
                onKeyDown={(e) => {
                  if (e.key !== "Enter" && e.key !== " ") return;
                  e.preventDefault();
                  toggleExpand(o.id);
                }}
              >
                <span className="mp-numero">#{pad7(o.id)}</span>
                <EstadoBadge status={o.status} />
                <AlertaBadge dias={dias} status={o.status} />
                <span className="mp-fecha">{formatFecha(o.fecha)}</span>
                <strong className="mp-total">{money(o.total)}</strong>
                <span aria-hidden="true">{isExpanded ? "▲" : "▼"}</span>
                {o.servicioNombre && <span className="mp-servicio">{o.servicioNombre}</span>}
              </div>

              {isExpanded && (
                <div className="mp-detalle">
                  <Recorrido status={o.status} />

                  {o.items?.length > 0 && (
                    <table className="mp-items">
                      <thead>
                        <tr>
                          <th scope="col">Insumo</th>
                          <th scope="col" className="num">Cantidad</th>
                          <th scope="col" className="num">Subtotal</th>
                        </tr>
                      </thead>
                      <tbody>
                        {o.items.map((it, i) => (
                          <tr key={i}>
                            <td>{it.name || it.nombre}</td>
                            <td className="num">{it.qty || it.cantidad}</td>
                            <td className="num">{money(it.subtotal)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}

                  {o.nota && o.nota !== "—" && <p><strong>Nota:</strong> {o.nota}</p>}

                  <div className="mp-acciones">
                    <button
                      type="button"
                      className="btn"
                      onClick={() => onVerRemito(o)}
                      disabled={pdfLoading && pdfOrder?.id === o.id}
                    >
                      {pdfLoading && pdfOrder?.id === o.id ? "Cargando…" : "Ver remito"}
                    </button>
                    {/* Repetir: deja el carrito igual a este pedido para
                        editarlo y mandarlo de nuevo. Sale con numero nuevo. */}
                    {o.items?.length > 0 && conRepetir.has(Number(o.ServicioID)) && (
                      <>
                        <button type="button" className="btn mp-repetir" onClick={() => repetir(o)}>
                          Repetir este pedido
                        </button>
                        <span className="pantalla-sub">
                          Se carga en el carrito: ahí podés cambiar cantidades, sacar o agregar insumos, y enviarlo como un pedido nuevo.
                        </span>
                      </>
                    )}
                  </div>
                </div>
              )}
            </article>
          );
        })}
      </div>

      {/* Modal PDF */}
      {pdfOrder && (
        <div className="ventana-fondo">
          <div className="ventana" role="dialog" aria-modal="true" aria-label={`Remito #${pad7(pdfOrder.id)}`}>
            <div className="ventana-cabecera">
              <strong>Remito #{pad7(pdfOrder.id)}</strong>
              <div className="mp-acciones">
                {pdfUrl && <a className="pill" href={pdfUrl} target="_blank" rel="noreferrer">Abrir</a>}
                <button type="button" className="pill" onClick={() => descargarRemitoExcel(pdfOrder.id)}>Descargar Excel</button>
                <button type="button" className="pill danger" onClick={closePdf}>Cerrar</button>
              </div>
            </div>
            <div className="ventana-cuerpo">
              {pdfErr && <div className="state error" role="alert">{pdfErr}</div>}
              {pdfLoading && <div className="state">Cargando remito…</div>}
              {pdfUrl && !pdfErr && <iframe src={pdfUrl} title="Remito" />}
            </div>
          </div>
        </div>
      )}

    </div>
  );
}