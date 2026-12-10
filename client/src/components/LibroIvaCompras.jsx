// client/src/components/LibroIvaCompras.jsx
//
// Libro IVA compras del mes (parte 3e): facturas, notas de débito y de crédito
// de los proveedores, con el IVA por alícuota. Las NC van en negativo. Se
// descarga para el contador.
import { useCallback, useEffect, useState } from "react";
import { api } from "../api/client";
import { formatMoney, csvNumber } from "../utils/format";

const mesActual = () => new Date().toLocaleDateString("en-CA", { timeZone: "America/Argentina/Cordoba" }).slice(0, 7);
const pct = (a) => `${String(a).replace(".", ",")}%`;
const errorDe = (e) => e?.response?.data?.error || e?.message || "No se pudo cargar el libro";

export default function LibroIvaCompras() {
  const [periodo, setPeriodo] = useState(mesActual);
  const [libro, setLibro] = useState(null);
  const [err, setErr] = useState("");
  const [cargando, setCargando] = useState(false);

  const cargar = useCallback(async () => {
    if (!periodo) return;
    setCargando(true); setErr("");
    try {
      const { data } = await api.get("/deposito/libro-iva-compras", { params: { periodo } });
      setLibro(data);
    } catch (e) { setErr(errorDe(e)); setLibro(null); } finally { setCargando(false); }
  }, [periodo]);

  useEffect(() => { cargar(); }, [cargar]);

  const alic = libro?.alicuotas ?? [];
  const otras = [["noGravado", "No gravado"], ["exento", "Exento"], ["percIva", "Percep. IVA"], ["percIibb", "Percep. IIBB"], ["internos", "Imp. internos"]];
  // Sólo las columnas con algo en el mes, para que la tabla entre en pantalla.
  const otrasConDatos = otras.filter(([k]) => libro?.totales?.[k]);

  const descargar = () => {
    const esc = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
    const cab = ["Fecha", "Tipo", "Cód. ARCA", "Comprobante", "CUIT", "Proveedor", "Condición IVA",
      ...alic.flatMap((a) => [`Neto ${pct(a)}`, `IVA ${pct(a)}`]), ...otras.map(([, l]) => l), "Jurisdicción IIBB", "Total"];
    const filas = libro.filas.map((f) => [esc(f.fecha), esc(f.tipoNombre), f.codigoArca ?? "", esc(f.numero), esc(f.cuit), esc(f.razonSocial),
      esc(f.condicionIva), ...alic.flatMap((a) => [csvNumber(f.netos[a] ?? 0), csvNumber(f.ivas[a] ?? 0)]),
      ...otras.map(([k]) => csvNumber(f[k])), esc(f.jurisdiccionesIibb), csvNumber(f.total)].join(";"));
    const t = libro.totales;
    const total = ["", "", "", "", "", esc("TOTAL"), "",
      ...libro.resumen.flatMap((r) => [csvNumber(r.neto), csvNumber(r.iva)]), ...otras.map(([k]) => csvNumber(t[k])), "", csvNumber(t.total)].join(";");
    const blob = new Blob(["﻿" + [cab.map(esc).join(";"), ...filas, total].join("\r\n")], { type: "text/csv;charset=utf-8;" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `libro_iva_compras_${libro.periodo}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  };

  return (
    <div>
      <div className="dep-topbar">
        <h2 className="deposito-title">Libro IVA compras</h2>
        <div className="deposito-header-actions">
          <label className="deposito-field" style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <span>Mes</span>
            <input className="deposito-search" type="month" value={periodo} onChange={(e) => setPeriodo(e.target.value)} style={{ maxWidth: 170 }} />
          </label>
          <button type="button" className="pill" onClick={descargar} disabled={!libro?.filas.length}>Descargar para el contador</button>
        </div>
      </div>
      <p className="deposito-footnote">
        Facturas, notas de débito y notas de crédito de proveedores cargadas en la app, por fecha del comprobante.
        Las notas de crédito restan. Se descarga en un archivo que abre Excel.
      </p>
      {err && <div className="state error deposito-state">{err}</div>}
      {cargando && <div className="deposito-state">Cargando…</div>}

      {libro && !cargando && (libro.filas.length === 0 ? (
        <div className="deposito-footnote">No hay comprobantes de compra en este mes.</div>
      ) : (
        <>
          <div className="deposito-summary" style={{ display: "flex", gap: 12, flexWrap: "wrap", margin: "8px 0 12px" }}>
            {libro.resumen.map((r) => (
              <div className="deposito-summary-card" key={r.alicuota}>
                <div className="deposito-summary-label">IVA {pct(r.alicuota)}</div>
                <div className="deposito-summary-value">{formatMoney(r.iva)}</div>
                <div className="deposito-summary-sub">sobre neto {formatMoney(r.neto)}</div>
              </div>
            ))}
            <div className="deposito-summary-card" style={{ borderColor: "#1d4ed8" }}>
              <div className="deposito-summary-label">Crédito fiscal (IVA)</div>
              <div className="deposito-summary-value" style={{ color: "#1d4ed8" }}>{formatMoney(libro.totales.iva)}</div>
              <div className="deposito-summary-sub">Total comprado {formatMoney(libro.totales.total)}</div>
            </div>
          </div>

          <div className="deposito-table-wrapper">
            <table className="deposito-table" aria-label="Libro IVA compras">
              <thead>
                <tr>
                  <th scope="col">Fecha</th><th scope="col">Comprobante</th><th scope="col">Proveedor</th>
                  {alic.map((a) => <th scope="col" className="deposito-th--numeric" key={`n${a}`}>Neto {pct(a)}</th>)}
                  {alic.map((a) => <th scope="col" className="deposito-th--numeric" key={`i${a}`}>IVA {pct(a)}</th>)}
                  {otrasConDatos.map(([k, l]) => <th scope="col" className="deposito-th--numeric" key={k}>{l}</th>)}
                  <th scope="col" className="deposito-th--numeric">Total</th>
                </tr>
              </thead>
              <tbody>
                {libro.filas.map((f) => (
                  <tr key={f.id}>
                    <td>{f.fecha}</td>
                    <td>{f.tipoNombre} <span className="deposito-code">{f.numero}</span>{f.codigoArca ? ` · cód. ${f.codigoArca}` : ""}</td>
                    <td>{f.razonSocial}<div className="deposito-footnote" style={{ margin: 0 }}>CUIT {f.cuit}</div></td>
                    {alic.map((a) => <td className="deposito-td--numeric" key={`n${a}`}>{f.netos[a] ? formatMoney(f.netos[a]) : ""}</td>)}
                    {alic.map((a) => <td className="deposito-td--numeric" key={`i${a}`}>{f.ivas[a] ? formatMoney(f.ivas[a]) : ""}</td>)}
                    {otrasConDatos.map(([k]) => <td className="deposito-td--numeric" key={k}>{f[k] ? formatMoney(f[k]) : ""}</td>)}
                    <td className="deposito-td--numeric" style={{ fontWeight: 600 }}>{formatMoney(f.total)}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr style={{ fontWeight: 700 }}>
                  <td colSpan={3}>Total del mes</td>
                  {libro.resumen.map((r) => <td className="deposito-td--numeric" key={`n${r.alicuota}`}>{formatMoney(r.neto)}</td>)}
                  {libro.resumen.map((r) => <td className="deposito-td--numeric" key={`i${r.alicuota}`}>{formatMoney(r.iva)}</td>)}
                  {otrasConDatos.map(([k]) => <td className="deposito-td--numeric" key={k}>{formatMoney(libro.totales[k])}</td>)}
                  <td className="deposito-td--numeric">{formatMoney(libro.totales.total)}</td>
                </tr>
              </tfoot>
            </table>
          </div>
        </>
      ))}
    </div>
  );
}
