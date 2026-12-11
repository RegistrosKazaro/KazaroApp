// client/src/components/MarcasUnidadesDeposito.jsx
//
// Marcas y unidades de medida (parte 6, como Flexxus). Se asignan a cada
// insumo desde Admin → Productos. El código es el que va a viajar a Flexxus.
import { useCallback, useEffect, useState } from "react";
import { api } from "../api/client";

const errorDe = (e) => e?.response?.data?.error || e?.message || "No se pudo completar la operación";

function Catalogo({ tipo, titulo, singular, ayudaCodigo }) {
  const [rows, setRows] = useState(null);
  const [nombre, setNombre] = useState("");
  const [codigo, setCodigo] = useState("");
  const [err, setErr] = useState("");
  const [ok, setOk] = useState("");
  const [enviando, setEnviando] = useState(false);

  const cargar = useCallback(() => api.get(`/deposito/catalogos/${tipo}`)
    .then(({ data }) => setRows(data?.rows ?? []))
    .catch((e) => setErr(errorDe(e))), [tipo]);
  useEffect(() => { cargar(); }, [cargar]);

  const hacer = async (fn, mensaje) => {
    setEnviando(true); setErr(""); setOk("");
    try { await fn(); setOk(mensaje); await cargar(); return true; }
    catch (e) { setErr(errorDe(e)); return false; }
    finally { setEnviando(false); }
  };

  const agregar = async (e) => {
    e.preventDefault();
    if (await hacer(() => api.post(`/deposito/catalogos/${tipo}`, { nombre, codigo }), `${singular} "${nombre.trim()}" agregada.`)) {
      setNombre(""); setCodigo("");
    }
  };
  const renombrar = (r) => {
    const n = window.prompt(`Nombre de la ${singular.toLowerCase()}:`, r.nombre);
    if (n === null) return;
    const c = window.prompt(`Código (${ayudaCodigo}):`, r.codigo || "");
    if (c === null) return;
    hacer(() => api.put(`/deposito/catalogos/${tipo}/${r.id}`, { nombre: n, codigo: c }), `${singular} actualizada.`);
  };
  const activar = (r) => hacer(() => api.put(`/deposito/catalogos/${tipo}/${r.id}`, { activo: !r.activo }),
    r.activo ? `"${r.nombre}" desactivada: ya no se ofrece, pero los insumos que la tienen la conservan.` : `"${r.nombre}" activada.`);

  return (
    <section style={{ flex: "1 1 360px", minWidth: 0 }}>
      <h3 style={{ margin: "0 0 8px" }}>{titulo}</h3>
      <form onSubmit={agregar} style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 10 }}>
        <input className="deposito-search" placeholder="Nombre" value={nombre} onChange={(e) => setNombre(e.target.value)}
          aria-label={`Nombre de la nueva ${singular.toLowerCase()}`} style={{ flex: "2 1 160px", minWidth: 0 }} disabled={enviando} />
        <input className="deposito-search" placeholder={`Código (${ayudaCodigo})`} value={codigo} onChange={(e) => setCodigo(e.target.value)}
          aria-label={`Código de la nueva ${singular.toLowerCase()}`} style={{ flex: "1 1 100px", minWidth: 0 }} disabled={enviando} />
        <button type="submit" className="pill" disabled={enviando || !nombre.trim()}>Agregar</button>
      </form>
      {err && <div className="state error">{err}</div>}
      {ok && <div className="state">{ok}</div>}
      {!rows && !err && <div className="deposito-footnote">Cargando…</div>}
      {rows && (
        <table className="deposito-table" aria-label={titulo}>
          <thead><tr><th>Código</th><th>Nombre</th><th style={{ textAlign: "right" }}>Insumos</th><th aria-label="Acciones" /></tr></thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id} style={r.activo ? undefined : { color: "#94a3b8" }}>
                <td><code>{r.codigo || "—"}</code></td>
                <td>{r.nombre}{!r.activo && " · desactivada"}</td>
                <td style={{ textAlign: "right" }}>{r.insumos}</td>
                <td style={{ whiteSpace: "nowrap", textAlign: "right" }}>
                  <button type="button" className="pill pill--ghost" onClick={() => renombrar(r)} disabled={enviando}>Editar</button>{" "}
                  <button type="button" className="pill pill--ghost" onClick={() => activar(r)} disabled={enviando}>
                    {r.activo ? "Desactivar" : "Activar"}
                  </button>
                </td>
              </tr>
            ))}
            {!rows.length && <tr><td colSpan={4} className="deposito-footnote">Todavía no hay ninguna.</td></tr>}
          </tbody>
        </table>
      )}
    </section>
  );
}

export default function MarcasUnidadesDeposito() {
  return (
    <div>
      <div className="dep-topbar"><h2 className="deposito-title">Marcas y unidades</h2></div>
      <p className="deposito-footnote" style={{ marginTop: 0 }}>
        Se le asignan a cada insumo desde Admin → Productos. El código es el que se va a usar con Flexxus.
      </p>
      <div style={{ display: "flex", gap: 24, flexWrap: "wrap", alignItems: "flex-start" }}>
        <Catalogo tipo="marcas" titulo="Marcas" singular="Marca" ayudaCodigo="opcional" />
        <Catalogo tipo="unidades" titulo="Unidades de medida" singular="Unidad" ayudaCodigo="ej. LT" />
      </div>
    </div>
  );
}
