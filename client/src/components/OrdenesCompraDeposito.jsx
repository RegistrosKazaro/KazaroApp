// client/src/components/OrdenesCompraDeposito.jsx
//
// Órdenes de compra (parte 4): qué se le pidió a cada proveedor y cuánto llegó.
// El depósito, al cargar el remito en Ingresos, elige la orden; acá se ve lo
// recibido y lo pendiente. El stock no cambia acá.
import { useCallback, useEffect, useState } from "react";
import { api } from "../api/client";
import { formatMoney, formatNumber } from "../utils/format";
import BuscadorInsumos from "./BuscadorInsumos";
import { abrirPdf } from "../utils/abrirPdf";

const hoy = () => new Date().toLocaleDateString("en-CA", { timeZone: "America/Argentina/Cordoba" });
const errorDe = (e) => e?.response?.data?.error || e?.message || "No se pudo completar la operación";
const ENTREGA = {
  pendiente: { texto: "Sin recibir", color: "#b45309" },
  parcial: { texto: "Llegó una parte", color: "#2563eb" },
  completa: { texto: "Completa", color: "#166534" },
};
const ESTADO = { abierta: "Abierta", cerrada: "Cerrada", anulada: "Anulada" };

function Entrega({ o }) {
  if (o.estado !== "abierta") return <span style={{ color: "#64748b", fontWeight: 600 }}>{ESTADO[o.estado]}</span>;
  const e = ENTREGA[o.entrega] ?? ENTREGA.pendiente;
  return <span style={{ color: e.color, fontWeight: 600 }}>{e.texto}</span>;
}

/* ===== Nueva orden ===== */
function FormOrden({ onListo, onCancelar }) {
  const [proveedores, setProveedores] = useState([]);
  const [proveedorId, setProveedorId] = useState("");
  const [fecha, setFecha] = useState(hoy());
  const [entregaEstimada, setEntregaEstimada] = useState("");
  const [observaciones, setObservaciones] = useState("");
  const [items, setItems] = useState([]);
  const [guardando, setGuardando] = useState(false);
  const [err, setErr] = useState("");

  useEffect(() => {
    api.get("/deposito/proveedores")
      .then(({ data }) => setProveedores((data?.rows ?? []).filter((p) => p.activo)))
      .catch((e) => setErr(errorDe(e)));
  }, []);

  const agregar = (p) => {
    const pid = Number(p.id);
    setItems((prev) => prev.some((it) => it.productoId === pid) ? prev
      : [...prev, { productoId: pid, nombre: p.name ?? "", codigo: p.code ?? "", cantidad: "", precioUnitario: "" }]);
  };
  const cambiar = (pid, campo, valor) => setItems((prev) => prev.map((x) => (x.productoId === pid ? { ...x, [campo]: valor } : x)));
  const total = items.reduce((t, it) => t + (Number(it.cantidad) || 0) * (Number(it.precioUnitario) || 0), 0);
  const puedeGuardar = proveedorId && fecha && items.length > 0 && items.every((it) => Number(it.cantidad) > 0);

  const guardar = async () => {
    setGuardando(true); setErr("");
    try {
      const { data } = await api.post("/deposito/ordenes-compra", {
        proveedorId: Number(proveedorId), fecha, entregaEstimada: entregaEstimada || null, observaciones: observaciones.trim(),
        items: items.map((it) => ({ productoId: it.productoId, cantidad: Number(it.cantidad), precioUnitario: it.precioUnitario })),
      });
      onListo(`Orden ${data.numero} creada.`);
    } catch (e) { setErr(errorDe(e)); } finally { setGuardando(false); }
  };

  return (
    <div className="deposito-items-panel">
      <div className="deposito-items-title">Nueva orden de compra</div>
      {err && <div className="state error" style={{ marginBottom: 8 }}>{err}</div>}
      <div className="dev-confirmar">
        <label className="deposito-field" style={{ flex: "1 1 240px" }}>
          <span>Proveedor</span>
          <select className="deposito-search" value={proveedorId} style={{ maxWidth: "none", width: "100%" }} onChange={(e) => setProveedorId(e.target.value)}>
            <option value="">{proveedores.length ? "Elegí el proveedor…" : "No hay proveedores: dalos de alta en Proveedores"}</option>
            {proveedores.map((p) => <option key={p.id} value={p.id}>{p.razonSocial} · {p.cuit}</option>)}
          </select>
        </label>
        <label className="deposito-field" style={{ flex: "0 1 150px" }}>
          <span>Fecha</span>
          <input className="deposito-search" type="date" value={fecha} style={{ maxWidth: "none", width: "100%" }} onChange={(e) => setFecha(e.target.value)} />
        </label>
        <label className="deposito-field" style={{ flex: "0 1 170px" }}>
          <span>Entrega estimada (opcional)</span>
          <input className="deposito-search" type="date" value={entregaEstimada} min={fecha} style={{ maxWidth: "none", width: "100%" }}
            onChange={(e) => setEntregaEstimada(e.target.value)} />
        </label>
        <label className="deposito-field" style={{ flex: "1 1 220px" }}>
          <span>Observaciones</span>
          <input className="deposito-search" value={observaciones} style={{ maxWidth: "none", width: "100%" }} onChange={(e) => setObservaciones(e.target.value)} />
        </label>
      </div>

      <table className="deposito-items-table" style={{ marginTop: 10 }} aria-label="Insumos de la orden">
        <thead>
          <tr>
            <th scope="col">Código</th><th scope="col">Insumo</th>
            <th scope="col" className="numeric" style={{ width: 110 }}>Cantidad</th>
            <th scope="col" className="numeric" style={{ width: 140 }}>Precio pactado (opcional)</th>
            <th scope="col" style={{ width: 40 }}></th>
          </tr>
        </thead>
        <tbody>
          {items.map((it) => (
            <tr key={it.productoId}>
              <td>{it.codigo ? <span className="deposito-code">{it.codigo}</span> : "—"}</td>
              <td>{it.nombre}</td>
              <td className="numeric">
                <input type="number" min="1" value={it.cantidad} aria-label={`Cantidad de ${it.nombre}`} style={{ width: 90, textAlign: "right" }}
                  onChange={(e) => cambiar(it.productoId, "cantidad", e.target.value)} />
              </td>
              <td className="numeric">
                <input type="number" min="0" step="0.01" value={it.precioUnitario} aria-label={`Precio de ${it.nombre}`} style={{ width: 120, textAlign: "right" }}
                  onChange={(e) => cambiar(it.productoId, "precioUnitario", e.target.value)} />
              </td>
              <td style={{ textAlign: "center" }}>
                <button type="button" className="pill pill--ghost" title="Quitar" aria-label={`Quitar ${it.nombre}`} style={{ padding: "2px 8px", color: "#b91c1c" }}
                  onClick={() => setItems((prev) => prev.filter((x) => x.productoId !== it.productoId))}>✕</button>
              </td>
            </tr>
          ))}
          {!items.length && <tr><td colSpan={5} style={{ color: "#6b7280" }}>Buscá abajo los insumos que le pedís al proveedor.</td></tr>}
        </tbody>
      </table>
      <BuscadorInsumos onElegir={agregar} />

      <div style={{ display: "flex", gap: 10, marginTop: 12, flexWrap: "wrap", alignItems: "center" }}>
        <span style={{ marginRight: "auto", fontSize: ".9rem", color: "#334155" }}>
          {total > 0 ? `Total estimado ${formatMoney(total)} (sólo lo que tiene precio)` : "El stock no cambia: sube cuando llega el remito y se asocia la factura."}
        </span>
        <button type="button" className="pill pill--ghost" onClick={onCancelar} disabled={guardando}>Cancelar</button>
        <button type="button" className="pill" onClick={guardar} disabled={!puedeGuardar || guardando}>{guardando ? "Guardando…" : "Crear orden"}</button>
      </div>
    </div>
  );
}

/* ===== Detalle ===== */
function DetalleOrden({ id, onVolver, onCambio }) {
  const [o, setO] = useState(null);
  const [err, setErr] = useState("");

  const cargar = useCallback(async () => {
    try { const { data } = await api.get(`/deposito/ordenes-compra/${id}`); setO(data); }
    catch (e) { setErr(errorDe(e)); }
  }, [id]);
  useEffect(() => { cargar(); }, [cargar]);

  const terminar = async (accion) => {
    const motivo = window.prompt(accion === "anular"
      ? `¿Por qué se anula la orden ${o.numero}?`
      : `¿Por qué se cierra la orden ${o.numero} sin esperar lo que falta?`);
    if (motivo == null) return;
    setErr("");
    try {
      await api.post(`/deposito/ordenes-compra/${id}/${accion}`, { motivo });
      onCambio(`Orden ${o.numero} ${accion === "anular" ? "anulada" : "cerrada"}.`);
    } catch (e) { setErr(errorDe(e)); }
  };

  if (!o) return err ? <div className="state error deposito-state">{err}</div> : <div className="deposito-state">Cargando…</div>;
  return (
    <div>
      <div className="dep-topbar">
        <h2 className="deposito-title">Orden {o.numero}</h2>
        <div className="deposito-header-actions">
          <button type="button" className="pill pill--ghost" onClick={onVolver}>Volver</button>
          <button type="button" className="pill pill--ghost"
            onClick={() => { setErr(""); abrirPdf(`/deposito/ordenes-compra/${id}/pdf`).catch((e) => setErr(errorDe(e))); }}>Imprimir</button>
          {o.estado === "abierta" && (o.remitos.length === 0
            ? <button type="button" className="pill pill--ghost" style={{ color: "#b91c1c" }} onClick={() => terminar("anular")}>Anular</button>
            : <button type="button" className="pill pill--ghost" onClick={() => terminar("cerrar")}>Cerrar sin esperar el resto</button>)}
        </div>
      </div>
      <p className="deposito-footnote">
        {o.proveedor} · CUIT {o.cuit} · {o.fecha}{o.entregaEstimada ? ` · entrega estimada ${o.entregaEstimada}` : ""} · <Entrega o={o} />
        {o.observaciones ? ` · ${o.observaciones}` : ""}{o.motivoCierre ? ` · motivo: ${o.motivoCierre}` : ""}
      </p>
      {err && <div className="state error deposito-state">{err}</div>}
      <div className="deposito-table-wrapper">
        <table className="deposito-table" aria-label="Insumos de la orden">
          <thead>
            <tr>
              <th scope="col">Insumo</th><th scope="col" className="deposito-th--numeric">Pedido</th>
              <th scope="col" className="deposito-th--numeric">Llegó</th><th scope="col" className="deposito-th--numeric">Falta</th>
              <th scope="col" className="deposito-th--numeric">Precio pactado</th>
            </tr>
          </thead>
          <tbody>
            {o.items.map((it) => (
              <tr key={it.productoId}>
                <td>{it.codigo && <span className="deposito-code">{it.codigo}</span>} {it.nombre}</td>
                <td className="deposito-td--numeric">{formatNumber(it.cantidad)}</td>
                <td className="deposito-td--numeric">{formatNumber(it.recibido)}{it.recibido > it.cantidad && <span style={{ color: "#b45309" }}> (de más)</span>}</td>
                <td className="deposito-td--numeric" style={{ fontWeight: it.pendiente ? 700 : 400, color: it.pendiente ? "#b45309" : "#166534" }}>
                  {it.pendiente ? formatNumber(it.pendiente) : "—"}
                </td>
                <td className="deposito-td--numeric">{it.precioUnitario != null ? formatMoney(it.precioUnitario) : "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="deposito-footnote" style={{ marginTop: 10 }}>
        {o.remitos.length
          ? `Remitos de esta orden: ${o.remitos.map((r) => `${r.numero} (${r.fecha}${r.estado === "facturado" ? ", facturado" : ""})`).join(" · ")}`
          : "Todavía no llegó ningún remito de esta orden. En Ingresos, al cargar el remito, elegí esta orden."}
        {o.totalEstimado != null && ` · Total estimado ${formatMoney(o.totalEstimado)}`}
      </p>
    </div>
  );
}

/* ===== Lista ===== */
export default function OrdenesCompraDeposito() {
  const [rows, setRows] = useState([]);
  const [estado, setEstado] = useState("abierta");
  const [err, setErr] = useState("");
  const [msg, setMsg] = useState("");
  const [nueva, setNueva] = useState(false);
  const [verId, setVerId] = useState(null);

  const cargar = useCallback(async () => {
    setErr("");
    try {
      const { data } = await api.get("/deposito/ordenes-compra", { params: { estado: estado || undefined } });
      setRows(data?.rows ?? []);
    } catch (e) { setErr(errorDe(e)); }
  }, [estado]);
  useEffect(() => { cargar(); }, [cargar]);

  const listo = (texto) => { setMsg(texto); setNueva(false); setVerId(null); cargar(); };

  if (verId) return <DetalleOrden id={verId} onVolver={() => setVerId(null)} onCambio={listo} />;

  return (
    <div>
      <div className="dep-topbar">
        <h2 className="deposito-title">Órdenes de compra</h2>
        <div className="deposito-header-actions">
          {[["abierta", "Abiertas"], ["", "Todas"]].map(([k, l]) => (
            <button key={l} type="button" className={`pill${estado === k ? "" : " pill--ghost"}`} onClick={() => setEstado(k)}>{l}</button>
          ))}
          {!nueva && <button type="button" className="pill" onClick={() => { setMsg(""); setNueva(true); }}>Nueva orden</button>}
        </div>
      </div>
      <p className="deposito-footnote">
        Lo que se le pide a cada proveedor. Cuando llega el remito, en Ingresos se elige la orden y acá se ve qué llegó y qué falta.
      </p>
      {err && <div className="state error deposito-state">{err}</div>}
      {msg && <div className="state deposito-state">{msg}</div>}
      {nueva && <FormOrden onListo={listo} onCancelar={() => setNueva(false)} />}

      <div className="deposito-table-wrapper">
        <table className="deposito-table" aria-label="Órdenes de compra">
          <thead>
            <tr>
              <th scope="col">Orden</th><th scope="col">Fecha</th><th scope="col">Proveedor</th><th scope="col">Entrega estimada</th>
              <th scope="col">Estado</th><th scope="col" className="deposito-th--numeric">Insumos</th><th scope="col" aria-label="Acciones" />
            </tr>
          </thead>
          <tbody>
            {rows.map((o) => (
              <tr key={o.id}>
                <td><span className="deposito-code">{o.numero}</span></td>
                <td>{o.fecha}</td>
                <td>{o.proveedor}</td>
                <td>{o.entregaEstimada ?? "—"}{o.estado === "abierta" && o.entrega !== "completa" && o.entregaEstimada && o.entregaEstimada < hoy()
                  && <span style={{ color: "#b91c1c", fontWeight: 700 }}> · atrasada</span>}</td>
                <td><Entrega o={o} /></td>
                <td className="deposito-td--numeric">{o.items.length}</td>
                <td><button type="button" className="pill pill--ghost" onClick={() => setVerId(o.id)}>Ver</button></td>
              </tr>
            ))}
            {!rows.length && <tr><td colSpan={7} style={{ color: "#6b7280" }}>{estado ? "No hay órdenes abiertas." : "Todavía no hay órdenes de compra."}</td></tr>}
          </tbody>
        </table>
      </div>
    </div>
  );
}
