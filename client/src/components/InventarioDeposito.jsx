// client/src/components/InventarioDeposito.jsx
//
// Toma de inventario, como en Flexxus: se abre un conteo, se carga lo que se
// contó de cada insumo y al cerrarlo la app ajusta las diferencias (motivo
// "Conteo de inventario", queda en el Historial). Lo que no se cuenta no se toca,
// así que se puede contar sólo un sector.
import { useCallback, useEffect, useMemo, useState } from "react";
import { api } from "../api/client";
import { formatNumber } from "../utils/format";
import { formatoFechaHoraAr } from "../utils/fechas";

export default function InventarioDeposito() {
  const [lista, setLista] = useState([]);
  const [actual, setActual] = useState(null);      // { inventario, items }
  const [nombre, setNombre] = useState("");
  const [buscar, setBuscar] = useState("");
  const [soloSinContar, setSoloSinContar] = useState(false);
  const [escrito, setEscrito] = useState({});      // productoId -> texto del input
  const [err, setErr] = useState("");
  const [msg, setMsg] = useState("");
  const [ocupado, setOcupado] = useState(false);

  const error = (e) => setErr(e?.response?.data?.error || e.message);

  const cargarLista = useCallback(async () => {
    try {
      const { data } = await api.get("/deposito/inventarios");
      setLista(data?.rows ?? []);
    } catch (e) { error(e); }
  }, []);

  useEffect(() => { cargarLista(); }, [cargarLista]);

  const abrir = async (id) => {
    setErr(""); setMsg(""); setEscrito({}); setBuscar("");
    try {
      const { data } = await api.get(`/deposito/inventarios/${id}`);
      setActual(data);
    } catch (e) { error(e); }
  };

  const crear = async () => {
    setErr(""); setOcupado(true);
    try {
      const { data } = await api.post("/deposito/inventarios", { nombre });
      setNombre("");
      await cargarLista();
      await abrir(data.id);
    } catch (e) { error(e); } finally { setOcupado(false); }
  };

  const guardar = async (fila) => {
    const texto = escrito[fila.productoId];
    if (texto === undefined) return;                         // no lo tocó
    const contado = texto.trim() === "" ? null : Number(texto.replace(",", "."));
    if (contado === fila.contado) return;
    setErr("");
    try {
      const { data } = await api.put(`/deposito/inventarios/${actual.inventario.id}/items/${fila.productoId}`, { contado });
      setActual((a) => ({ ...a, items: a.items.map((x) => (x.productoId === fila.productoId ? data : x)) }));
      setEscrito((s) => { const resto = { ...s }; delete resto[fila.productoId]; return resto; });
    } catch (e) { error(e); }
  };

  const cerrar = async () => {
    const conDif = actual.items.filter((x) => x.diferencia != null && x.diferencia !== 0).length;
    const ok = window.confirm(
      `Cerrar "${actual.inventario.nombre}".\n\nSe van a ajustar ${conDif} insumos con diferencia. ` +
      "Lo que no se contó no se toca. Después no se puede cambiar. ¿Seguimos?");
    if (!ok) return;
    setOcupado(true); setErr("");
    try {
      const { data } = await api.post(`/deposito/inventarios/${actual.inventario.id}/cerrar`);
      await cargarLista();
      await abrir(actual.inventario.id);   // abrir() limpia el mensaje: va después
      setMsg(`Inventario cerrado: ${data.ajustados} insumos ajustados, ${data.sinContar} sin contar (no se tocaron).`);
    } catch (e) { error(e); } finally { setOcupado(false); }
  };

  const filas = useMemo(() => {
    if (!actual) return [];
    const q = buscar.trim().toLowerCase();
    return actual.items.filter((x) =>
      (!soloSinContar || x.contado == null) &&
      (!q || `${x.nombre} ${x.codigo ?? ""}`.toLowerCase().includes(q)));
  }, [actual, buscar, soloSinContar]);

  // ===== Lista de inventarios =====
  if (!actual) {
    const hayAbierto = lista.some((x) => x.estado === "abierto");
    return (
      <div>
        <div className="dep-topbar">
          <h2 className="deposito-title">Toma de inventario</h2>
        </div>
        <p className="deposito-footnote">
          Abrí un conteo, cargá lo que contaste y al cerrarlo la app ajusta las diferencias
          (queda en el Historial con el motivo "Conteo de inventario"). Lo que no cuentes no se toca.
        </p>
        {err && <div className="state error deposito-state">{err}</div>}

        {!hayAbierto && (
          <div className="deposito-header-actions" style={{ margin: "12px 0" }}>
            <label className="deposito-field" style={{ minWidth: 260 }}>
              <span>Nombre del conteo</span>
              <input className="deposito-search" value={nombre} placeholder="Ej: Conteo uniformes diciembre"
                onChange={(e) => setNombre(e.target.value)} />
            </label>
            <button type="button" className="pill" onClick={crear} disabled={ocupado || !nombre.trim()}>
              Abrir inventario
            </button>
          </div>
        )}

        <div className="deposito-table-wrapper">
          <table className="deposito-table" aria-label="Inventarios">
            <thead>
              <tr>
                <th scope="col">#</th>
                <th scope="col">Nombre</th>
                <th scope="col">Estado</th>
                <th scope="col" className="deposito-th--numeric">Contados</th>
                <th scope="col">Abierto</th>
                <th scope="col">Cerrado</th>
                <th scope="col"></th>
              </tr>
            </thead>
            <tbody>
              {!lista.length && <tr><td colSpan={7} className="deposito-empty">Todavía no hay inventarios.</td></tr>}
              {lista.map((x) => (
                <tr key={x.id} className="deposito-row">
                  <td>{x.id}</td>
                  <td>{x.nombre}</td>
                  <td>{x.estado === "abierto" ? "Abierto" : "Cerrado"}</td>
                  <td className="deposito-td--numeric">{formatNumber(x.contados)} de {formatNumber(x.total)}</td>
                  <td>{formatoFechaHoraAr(x.creado_at)} · {x.creado_por || "—"}</td>
                  <td>{x.cerrado_at ? `${formatoFechaHoraAr(x.cerrado_at)} · ${x.cerrado_por || "—"}` : "—"}</td>
                  <td><button type="button" className="pill" onClick={() => abrir(x.id)}>
                    {x.estado === "abierto" ? "Contar" : "Ver"}
                  </button></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    );
  }

  // ===== Un inventario =====
  const { inventario, items } = actual;
  const abierto = inventario.estado === "abierto";
  const contados = items.filter((x) => x.contado != null).length;
  const conDif = items.filter((x) => x.diferencia != null && x.diferencia !== 0).length;

  return (
    <div>
      <div className="dep-topbar">
        <h2 className="deposito-title">#{inventario.id} · {inventario.nombre} {abierto ? "" : "(cerrado)"}</h2>
        <div className="deposito-header-actions">
          <button type="button" className="pill pill--ghost" onClick={() => { setActual(null); setMsg(""); cargarLista(); }}>
            Volver
          </button>
          {abierto && (
            <button type="button" className="pill" onClick={cerrar} disabled={ocupado || !contados}>
              Cerrar y ajustar
            </button>
          )}
        </div>
      </div>

      {err && <div className="state error deposito-state">{err}</div>}
      {msg && <div className="state deposito-state">{msg}</div>}

      <div className="dep-order-kpis">
        <div className="dep-order-kpi dep-order-kpi--open">
          <span className="dep-order-kpi-num">{formatNumber(contados)} / {formatNumber(items.length)}</span>
          <span className="dep-order-kpi-lbl">insumos contados</span>
        </div>
        <div className="dep-order-kpi dep-order-kpi--prep">
          <span className="dep-order-kpi-num">{formatNumber(conDif)}</span>
          <span className="dep-order-kpi-lbl">con diferencia</span>
        </div>
      </div>

      <div className="deposito-header-actions" style={{ margin: "12px 0" }}>
        <input className="deposito-search" type="search" value={buscar} placeholder="Buscar insumo o código"
          onChange={(e) => setBuscar(e.target.value)} aria-label="Buscar insumo" style={{ minWidth: 260 }} />
        <label style={{ display: "flex", gap: 6, alignItems: "center" }}>
          <input type="checkbox" checked={soloSinContar} onChange={(e) => setSoloSinContar(e.target.checked)} />
          Sólo sin contar
        </label>
      </div>

      <div className="deposito-table-wrapper">
        <table className="deposito-table" aria-label="Conteo de insumos">
          <thead>
            <tr>
              <th scope="col">Insumo</th>
              <th scope="col" className="deposito-th--numeric">Sistema</th>
              <th scope="col" className="deposito-th--numeric">Contado</th>
              <th scope="col" className="deposito-th--numeric">Diferencia</th>
            </tr>
          </thead>
          <tbody>
            {!filas.length && <tr><td colSpan={4} className="deposito-empty">No hay insumos para mostrar.</td></tr>}
            {filas.map((x) => (
              <tr key={x.productoId} className="deposito-row">
                <td>
                  <div className="deposito-product-cell">
                    <span className="deposito-product-name">{x.nombre}</span>
                    <span className="deposito-product-code">{x.codigo ? `Cód. ${x.codigo}` : "Sin código"}</span>
                  </div>
                </td>
                <td className="deposito-td--numeric">{formatNumber(x.sistema)}</td>
                <td className="deposito-td--numeric">
                  {abierto ? (
                    <input className="deposito-search" type="text" inputMode="decimal" style={{ width: 90, textAlign: "right" }}
                      aria-label={`Contado de ${x.nombre}`}
                      value={escrito[x.productoId] ?? (x.contado ?? "")}
                      onChange={(e) => setEscrito((s) => ({ ...s, [x.productoId]: e.target.value }))}
                      onBlur={() => guardar(x)}
                      onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); }} />
                  ) : (x.contado == null ? "—" : formatNumber(x.contado))}
                </td>
                <td className="deposito-td--numeric" style={{ fontWeight: 700,
                  color: !x.diferencia ? undefined : x.diferencia > 0 ? "#16a34a" : "#dc2626" }}>
                  {x.diferencia == null ? "—" : x.diferencia > 0 ? `+${formatNumber(x.diferencia)}` : formatNumber(x.diferencia)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}