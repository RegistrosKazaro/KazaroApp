// Registro de actividad: quién hizo cada cosa que modifica datos, y cuándo.
import { useEffect, useMemo, useState } from "react";
import { api } from "../api/client";
import { describirActividad } from "../utils/actividad";
import { formatoFechaHoraAr } from "../utils/fechas";

const hoyAr = () => new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 10);

export default function ActividadSection() {
  const [usuario, setUsuario] = useState("");
  const [desde, setDesde] = useState(hoyAr());
  const [hasta, setHasta] = useState(hoyAr());
  const [buscar, setBuscar] = useState("");
  const [datos, setDatos] = useState({ filas: [], usuarios: [] });
  const [cargando, setCargando] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let vivo = true;
    setCargando(true);
    setError("");
    api.get("/admin/actividad", { params: { usuario: usuario || undefined, desde, hasta, limit: 2000 } })
      .then(({ data }) => { if (vivo) setDatos({ filas: data.filas || [], usuarios: data.usuarios || [] }); })
      .catch((e) => { if (vivo) setError(e?.response?.data?.error || "No se pudo cargar la actividad"); })
      .finally(() => { if (vivo) setCargando(false); });
    return () => { vivo = false; };
  }, [usuario, desde, hasta]);

  const filas = useMemo(() => {
    const q = buscar.trim().toLowerCase();
    const todas = datos.filas.map((f) => ({ ...f, texto: describirActividad(f) }));
    return q ? todas.filter((f) => `${f.texto} ${f.usuario}`.toLowerCase().includes(q)) : todas;
  }, [datos, buscar]);

  return (
    <section className="srv-card" aria-labelledby="actividad-titulo">
      <h3 id="actividad-titulo">Actividad</h3>
      <p className="muted" style={{ marginTop: 4 }}>
        Quién hizo cada cosa que cambia datos: pedidos, depósito, stock, usuarios. También quién entró al sistema.
        Los cambios de stock con los números de antes y después están en Historial.
      </p>

      <div className="toolbar" style={{ display: "flex", flexWrap: "wrap", gap: 12, alignItems: "flex-end", margin: "14px 0" }}>
        <label style={{ display: "grid", gap: 4 }}>
          Persona
          <select value={usuario} onChange={(e) => setUsuario(e.target.value)}>
            <option value="">Todas</option>
            {datos.usuarios.map((u) => <option key={u} value={u}>{u}</option>)}
          </select>
        </label>
        <label style={{ display: "grid", gap: 4 }}>
          Desde
          <input type="date" value={desde} max={hasta} onChange={(e) => setDesde(e.target.value)} />
        </label>
        <label style={{ display: "grid", gap: 4 }}>
          Hasta
          <input type="date" value={hasta} min={desde} onChange={(e) => setHasta(e.target.value)} />
        </label>
        <label style={{ display: "grid", gap: 4, flex: "1 1 220px" }}>
          Buscar
          <input type="search" value={buscar} placeholder="Número de pedido, acción o persona" onChange={(e) => setBuscar(e.target.value)} />
        </label>
      </div>

      {error && <div className="state error" role="alert">{error}</div>}
      {cargando && <div className="state">Cargando…</div>}
      {!cargando && !error && !filas.length && <div className="state">No hay actividad en ese período.</div>}

      {!cargando && filas.length > 0 && (
        <div style={{ overflowX: "auto" }}>
          <table style={{ width: "100%", borderCollapse: "collapse" }}>
            <thead>
              <tr><th>Fecha y hora</th><th>Persona</th><th>Qué hizo</th><th>Resultado</th></tr>
            </thead>
            <tbody>
              {filas.map((f) => (
                <tr key={f.id}>
                  <td style={{ whiteSpace: "nowrap" }}>{formatoFechaHoraAr(f.fecha)}</td>
                  <td>{f.usuario || "—"}</td>
                  <td>{f.texto}</td>
                  <td>
                    <span className={`estado ${Number(f.estado) < 400 ? "estado--closed" : "estado--demorado"}`}>
                      {Number(f.estado) < 400 ? "Hecho" : "No se pudo"}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {datos.filas.length >= 2000 && <p className="muted">Se muestran las 2.000 más recientes: acortá las fechas para ver el resto.</p>}
        </div>
      )}
    </section>
  );
}
