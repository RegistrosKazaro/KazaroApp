// client/src/components/StockDisponibleDeposito.jsx
//
// Stock disponible (parte 5, como Flexxus): el stock real menos lo que ya está
// pedido y todavía no salió (pedidos sin retirar y pendientes). Lo que está
// "por confirmar" se muestra aparte y no se resta.
import { Fragment, useEffect, useMemo, useState } from "react";
import { api } from "../api/client";
import { formatNumber } from "../utils/format";
import { normalizeText } from "../utils/text";

const errorDe = (e) => e?.response?.data?.error || e?.message || "No se pudo cargar el stock";
const ESTADO = {
  revision_deposito: "Por confirmar", open: "Pendiente", preparing: "En preparación", closed: "Listo para retirar",
};
const fechaCorta = (f) => (f ? String(f).slice(0, 10).split("-").reverse().join("/") : "—");

function PedidosDelInsumo({ productoId }) {
  const [rows, setRows] = useState(null);
  const [err, setErr] = useState("");
  useEffect(() => {
    api.get(`/deposito/stock-disponible/${productoId}`)
      .then(({ data }) => setRows(data?.rows ?? []))
      .catch((e) => setErr(errorDe(e)));
  }, [productoId]);
  if (err) return <div className="state error">{err}</div>;
  if (!rows) return <div className="deposito-footnote">Cargando…</div>;
  return (
    <table className="deposito-table" aria-label="Pedidos que lo comprometen" style={{ margin: "4px 0" }}>
      <thead><tr><th>Pedido</th><th>Servicio</th><th>Fecha</th><th>Estado</th><th style={{ textAlign: "right" }}>Unidades</th></tr></thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.pedidoId}>
            <td>#{r.numero}</td>
            <td>{r.servicio || "—"}</td>
            <td>{fechaCorta(r.fecha)}</td>
            <td>{r.contabilizado ? "Quedó pendiente" : ESTADO[String(r.status || "").toLowerCase()] || r.status}</td>
            <td style={{ textAlign: "right" }}>{formatNumber(r.comprometido || r.porConfirmar)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export default function StockDisponibleDeposito() {
  const [rows, setRows] = useState(null);
  const [err, setErr] = useState("");
  const [buscar, setBuscar] = useState("");
  const [todos, setTodos] = useState(false);
  const [abierto, setAbierto] = useState(null);

  useEffect(() => {
    api.get("/deposito/stock-disponible")
      .then(({ data }) => setRows(data?.rows ?? []))
      .catch((e) => setErr(errorDe(e)));
  }, []);

  const visibles = useMemo(() => {
    const q = normalizeText(buscar.trim());
    return (rows ?? [])
      .filter((r) => todos || r.comprometido > 0 || r.porConfirmar > 0)
      .filter((r) => !q || normalizeText(`${r.codigo ?? ""} ${r.nombre}`).includes(q))
      .sort((a, b) => a.disponible - b.disponible || a.nombre.localeCompare(b.nombre));
  }, [rows, buscar, todos]);
  const faltan = (rows ?? []).filter((r) => r.disponible < 0 && !r.dudoso).length;

  return (
    <div>
      <div className="dep-topbar"><h2 className="deposito-title">Stock disponible</h2></div>
      <p className="deposito-footnote" style={{ marginTop: 0 }}>
        Disponible = stock real menos lo pedido que todavía no salió del depósito (pedidos sin retirar y pendientes).
        Lo que está por confirmar se muestra aparte y no se resta.
      </p>
      {err && <div className="state error">{err}</div>}
      {rows && faltan > 0 && (
        <div className="state error" style={{ marginBottom: 10 }}>
          {faltan} insumo{faltan === 1 ? "" : "s"} con más pedido que stock.
        </div>
      )}
      <div style={{ display: "flex", gap: 12, alignItems: "center", flexWrap: "wrap", marginBottom: 10 }}>
        <input className="deposito-search" placeholder="Buscar por código o nombre…" value={buscar}
          onChange={(e) => setBuscar(e.target.value)} aria-label="Buscar insumo" />
        <label style={{ display: "flex", gap: 6, alignItems: "center" }}>
          <input type="checkbox" checked={todos} onChange={(e) => setTodos(e.target.checked)} />
          Ver también los que no tienen nada pedido
        </label>
      </div>
      {!rows && !err && <div className="deposito-footnote">Cargando…</div>}
      {rows && (
        <table className="deposito-table" aria-label="Stock disponible">
          <thead>
            <tr>
              <th>Código</th><th>Insumo</th>
              <th style={{ textAlign: "right" }}>Stock real</th>
              <th style={{ textAlign: "right" }}>Comprometido</th>
              <th style={{ textAlign: "right" }}>Disponible</th>
              <th style={{ textAlign: "right" }}>Por confirmar</th>
              <th aria-label="Acciones" />
            </tr>
          </thead>
          <tbody>
            {visibles.map((r) => (
              <Fragment key={r.productoId}>
                <tr>
                  <td><code>{r.codigo || "—"}</code></td>
                  <td>{r.nombre}{r.dudoso && <span className="deposito-footnote" title="Stock cargado de relleno, no es real"> · stock ficticio</span>}</td>
                  <td style={{ textAlign: "right" }}>{formatNumber(r.stock)}</td>
                  <td style={{ textAlign: "right" }}>{formatNumber(r.comprometido)}</td>
                  <td style={{ textAlign: "right", fontWeight: 700, color: r.disponible < 0 ? "#b91c1c" : undefined }}>
                    {formatNumber(r.disponible)}
                  </td>
                  <td style={{ textAlign: "right", color: "#64748b" }}>{r.porConfirmar ? formatNumber(r.porConfirmar) : "—"}</td>
                  <td>
                    {r.pedidos > 0 && (
                      <button type="button" className="pill pill--ghost" aria-expanded={abierto === r.productoId}
                        onClick={() => setAbierto(abierto === r.productoId ? null : r.productoId)}>
                        {abierto === r.productoId ? "Ocultar" : `Ver pedidos (${r.pedidos})`}
                      </button>
                    )}
                  </td>
                </tr>
                {abierto === r.productoId && (
                  <tr><td colSpan={7}><PedidosDelInsumo productoId={r.productoId} /></td></tr>
                )}
              </Fragment>
            ))}
            {!visibles.length && (
              <tr><td colSpan={7} className="deposito-footnote">No hay insumos con pedidos sin retirar{buscar ? " que coincidan" : ""}.</td></tr>
            )}
          </tbody>
        </table>
      )}
    </div>
  );
}
