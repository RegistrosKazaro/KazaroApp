// Buscador de insumos con lista desplegable (Ingresos y Órdenes de compra).
import { useEffect, useState } from "react";
import { api } from "../api/client";
import useDebounced from "../hooks/useDebounced";
import { formatNumber } from "../utils/format";

export default function BuscadorInsumos({ onElegir, placeholder = "Agregar insumo: buscar por nombre o código…" }) {
  const [q, setQ] = useState("");
  const [resultados, setResultados] = useState([]);
  const qDeb = useDebounced(q, 200);

  useEffect(() => {
    let vivo = true;
    const termino = qDeb.trim();
    if (termino.length < 2) { setResultados([]); return; }
    api.get("/deposito/productos", { params: { q: termino } })
      .then(({ data }) => { if (vivo) setResultados(Array.isArray(data) ? data.slice(0, 8) : []); })
      .catch(() => { if (vivo) setResultados([]); });
    return () => { vivo = false; };
  }, [qDeb]);

  return (
    <div style={{ position: "relative", marginTop: 10, width: "100%", maxWidth: 520 }}>
      <input type="search" className="deposito-search" style={{ width: "100%" }} autoComplete="off"
        placeholder={placeholder} value={q} onChange={(e) => setQ(e.target.value)} />
      {resultados.length > 0 && (
        <div style={{ position: "absolute", zIndex: 20, left: 0, right: 0, background: "#fff",
          border: "1px solid #d1d5db", borderRadius: 8, marginTop: 2, maxHeight: 280, overflowY: "auto",
          boxShadow: "0 8px 24px rgba(15,23,42,.12)" }}>
          {resultados.map((p) => (
            <button key={p.id} type="button" onClick={() => { onElegir(p); setQ(""); setResultados([]); }}
              style={{ display: "flex", gap: 10, width: "100%", border: 0, background: "#fff",
                padding: "8px 12px", cursor: "pointer", textAlign: "left", borderBottom: "1px solid #f1f5f9" }}>
              <span style={{ fontFamily: "ui-monospace, Menlo, Consolas, monospace", fontSize: ".75rem", color: "#4b5563", minWidth: 74 }}>
                {p.code || "—"}
              </span>
              <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                {p.name}
              </span>
              <span style={{ fontSize: ".8rem", color: "#6b7280" }}>stock {formatNumber(p.stock ?? 0)}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
