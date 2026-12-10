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

  useEffect(() => {
    primerCampo.current?.focus();
    const esc = (e) => { if (e.key === "Escape") onCancelar(); };
    window.addEventListener("keydown", esc);
    return () => window.removeEventListener("keydown", esc);
  }, [onCancelar]);

  const invalido = !fecha || fecha < hoyAr() ? "El día no puede ser anterior a hoy."
    : !desde || !hasta || desde >= hasta ? "El horario 'desde' tiene que ser antes del 'hasta'." : "";

  const confirmar = (e) => {
    e.preventDefault();
    if (invalido) return;
    try { localStorage.setItem(CLAVE, JSON.stringify({ desde, hasta })); } catch { /* sin storage */ }
    onConfirmar({ retiroFecha: fecha, retiroDesde: desde, retiroHasta: hasta });
  };

  const campo = { className: "deposito-search", style: { maxWidth: "none", width: "100%", minWidth: 0, boxSizing: "border-box" }, disabled: enviando };

  return (
    <div role="presentation" onClick={onCancelar}
      style={{ position: "fixed", inset: 0, background: "rgba(15,23,42,.45)", zIndex: 1000,
        display: "flex", alignItems: "center", justifyContent: "center", padding: 16 }}>
      <form role="dialog" aria-modal="true" aria-labelledby="ventana-retiro-titulo" onSubmit={confirmar}
        onClick={(e) => e.stopPropagation()}
        style={{ background: "#fff", borderRadius: 12, padding: 20, width: "min(500px, 100%)", boxShadow: "0 20px 50px rgba(15,23,42,.3)" }}>
        <h3 id="ventana-retiro-titulo" style={{ margin: "0 0 4px" }}>Listo para retirar: pedido #{pedido.displayId}</h3>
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
