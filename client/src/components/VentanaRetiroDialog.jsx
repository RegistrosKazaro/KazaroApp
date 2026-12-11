// client/src/components/VentanaRetiroDialog.jsx
//
// Al dejar un pedido "listo para retirar" el depósito indica desde qué día y en
// qué horario se puede pasar a buscarlo. Eso le llega al supervisor en el mail.
// El horario se recuerda del último cierre: casi siempre es el mismo.
import { useEffect, useRef, useState } from "react";

const CLAVE = "deposito.horarioRetiro";
const hoyAr = () => new Date().toLocaleDateString("en-CA", { timeZone: "America/Argentina/Cordoba" });

function ultimoHorario() {
  try {
    const h = JSON.parse(localStorage.getItem(CLAVE) || "{}");
    return { desde: h.desde || "08:00", hasta: h.hasta || "16:00" };
  } catch { return { desde: "08:00", hasta: "16:00" }; }
}

export default function VentanaRetiroDialog({ pedido, error, enviando, onConfirmar, onCancelar }) {
  const [fecha, setFecha] = useState(hoyAr);
  const [{ desde, hasta }, setHorario] = useState(ultimoHorario);
  const primerCampo = useRef(null);
  // En un pendiente se puede liberar sólo una parte: lo que no sale sigue pendiente.
  const lineas = pedido.esPendiente ? (pedido.items || []) : [];
  const [salen, setSalen] = useState(() => lineas.map((i) => Number(i.cantidad) || 0));

  useEffect(() => {
    primerCampo.current?.focus();
    const esc = (e) => { if (e.key === "Escape") onCancelar(); };
    window.addEventListener("keydown", esc);
    return () => window.removeEventListener("keydown", esc);
  }, [onCancelar]);

  const cantidadMal = lineas.some((i, k) => !Number.isInteger(salen[k]) || salen[k] < 0 || salen[k] > Number(i.cantidad));
  const invalido = cantidadMal ? "Cada cantidad tiene que estar entre 0 y lo pendiente."
    : lineas.length && !salen.some((c) => c > 0) ? "Elegí al menos un insumo para liberar."
    : !fecha || fecha < hoyAr() ? "El día no puede ser anterior a hoy."
    : !desde || !hasta || desde >= hasta ? "El horario 'desde' tiene que ser antes del 'hasta'." : "";

  const confirmar = (e) => {
    e.preventDefault();
    if (invalido) return;
    try { localStorage.setItem(CLAVE, JSON.stringify({ desde, hasta })); } catch { /* sin storage */ }
    const porInsumo = new Map();
    lineas.forEach((i, k) => porInsumo.set(i.productId, (porInsumo.get(i.productId) || 0) + salen[k]));
    onConfirmar({
      retiroFecha: fecha, retiroDesde: desde, retiroHasta: hasta,
      ...(lineas.length ? { items: [...porInsumo].map(([productoId, cantidad]) => ({ productoId, cantidad })) } : {}),
    });
  };

  const campo = { className: "deposito-search", style: { maxWidth: "none", width: "100%", minWidth: 0, boxSizing: "border-box" }, disabled: enviando };

  return (
    <div role="presentation" onClick={onCancelar}
      style={{ position: "fixed", inset: 0, background: "rgba(15,23,42,.45)", zIndex: 1000,
        display: "flex", alignItems: "center", justifyContent: "center", padding: 16 }}>
      <form role="dialog" aria-modal="true" aria-labelledby="ventana-retiro-titulo" onSubmit={confirmar}
        onClick={(e) => e.stopPropagation()}
        style={{ background: "#fff", borderRadius: 12, padding: 20, width: "min(500px, 100%)", boxShadow: "0 20px 50px rgba(15,23,42,.3)" }}>
        <h3 id="ventana-retiro-titulo" style={{ margin: "0 0 4px" }}>Listo para retirar: {pedido.esPendiente ? "pendiente del pedido" : "pedido"} #{pedido.displayId}</h3>
        <p className="deposito-footnote" style={{ marginTop: 0 }}>
          {pedido.servicioNombre ? `${pedido.servicioNombre}. ` : ""}
          Indicá desde qué día y en qué horario se puede retirar. Le llega por mail a quien hizo el pedido.
        </p>
        <div style={{ display: "grid", gridTemplateColumns: "minmax(160px, 1.4fr) 1fr 1fr", gap: 10 }}>
          <label className="deposito-field">
            <span>Desde el día</span>
            <input ref={primerCampo} type="date" min={hoyAr()} value={fecha} onChange={(e) => setFecha(e.target.value)} {...campo} />
          </label>
          <label className="deposito-field">
            <span>De las</span>
            <input type="time" value={desde} onChange={(e) => setHorario((h) => ({ ...h, desde: e.target.value }))} {...campo} />
          </label>
          <label className="deposito-field">
            <span>Hasta las</span>
            <input type="time" value={hasta} onChange={(e) => setHorario((h) => ({ ...h, hasta: e.target.value }))} {...campo} />
          </label>
        </div>
        {lineas.length > 0 && (
          <table className="deposito-table" style={{ marginTop: 12, width: "100%" }} aria-label="Qué se libera ahora">
            <thead><tr><th>Insumo</th><th style={{ textAlign: "right" }}>Pendiente</th><th style={{ textAlign: "right" }}>Sale ahora</th></tr></thead>
            <tbody>
              {lineas.map((i, k) => (
                <tr key={`${i.productId}-${k}`}>
                  <td>{i.nombre}</td>
                  <td style={{ textAlign: "right" }}>{i.cantidad}</td>
                  <td style={{ textAlign: "right" }}>
                    <input type="number" min={0} max={i.cantidad} step={1} value={Number.isNaN(salen[k]) ? "" : salen[k]}
                      aria-label={`Sale ahora de ${i.nombre}`} disabled={enviando}
                      onChange={(e) => setSalen((v) => v.map((x, j) => (j === k ? (e.target.value === "" ? NaN : Number(e.target.value)) : x)))}
                      className="deposito-search" style={{ width: 90, minWidth: 0, textAlign: "right" }} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {lineas.length > 0 && (
          <p className="deposito-footnote" style={{ margin: "6px 0 0" }}>Lo que no salga ahora sigue pendiente y vuelve a "Pendientes" cuando se retire esto.</p>
        )}
        {(invalido || error) && <div className="state error" style={{ marginTop: 10 }}>{invalido || error}</div>}
        <div style={{ display: "flex", gap: 10, justifyContent: "flex-end", marginTop: 14 }}>
          <button type="button" className="pill pill--ghost" onClick={onCancelar} disabled={enviando}>Cancelar</button>
          <button type="submit" className="pill" disabled={!!invalido || enviando}>
            {enviando ? "Guardando…" : "Marcar listo y avisar"}
          </button>
        </div>
      </form>
    </div>
  );
}
