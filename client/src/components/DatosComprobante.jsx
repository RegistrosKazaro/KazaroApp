// Los datos fiscales de un comprobante de proveedor: letra, número, IVA por
// alícuota, percepciones y total que tiene que cerrar. Lo usan Ingresos
// (factura) y la cuenta corriente del proveedor (notas de crédito y débito).
import { formatMoney } from "../utils/format";
import { ALICUOTAS, cent, discrimina, sumaComprobante } from "../utils/comprobanteCompra";

export default function DatosComprobante({ ficha, comp, setComp, disabled }) {
  const set = (campo, v) => setComp((c) => ({ ...c, [campo]: v }));
  const setAli = (a, campo, v) => setComp((c) => ({ ...c, alicuotas: { ...c.alicuotas, [a]: { ...c.alicuotas[a], [campo]: v } } }));
  const setPerc = (i, campo, v) => setComp((c) => ({ ...c, percepciones: c.percepciones.map((x, j) => (j === i ? { ...x, [campo]: v } : x)) }));
  const conIva = discrimina(comp.letra);
  const suma = sumaComprobante(comp);
  const cierra = comp.total !== "" && suma === cent(comp.total);
  const num = { type: "number", min: 0, step: "0.01", disabled, style: { width: 120, textAlign: "right" } };
  const campo = (etiqueta, nombre, extra = {}) => (
    <label className="deposito-field" style={{ flex: "0 1 150px" }}>
      <span>{etiqueta}</span>
      <input className="deposito-search" {...num} style={{ maxWidth: "none", width: "100%", textAlign: "right" }}
        value={comp[nombre]} onChange={(e) => set(nombre, e.target.value)} {...extra} />
    </label>
  );

  return (
    <fieldset style={{ border: "1px solid #e5e7eb", borderRadius: 8, padding: "6px 10px 10px", marginBottom: 10 }}>
      <legend style={{ fontSize: ".8rem", color: "#4b5563", padding: "0 4px" }}>
        Comprobante de {ficha.razonSocial} · CUIT {ficha.cuit} · {ficha.condicionNombre}
      </legend>
      <div className="dev-confirmar">
        <label className="deposito-field" style={{ flex: "0 1 90px" }}>
          <span>Letra</span>
          <select className="deposito-search" value={comp.letra} disabled={disabled}
            style={{ maxWidth: "none", width: "100%" }} onChange={(e) => set("letra", e.target.value)}>
            {ficha.letras.map((l) => <option key={l} value={l}>{l}</option>)}
          </select>
        </label>
        <label className="deposito-field" style={{ flex: "0 1 110px" }}>
          <span>Punto de venta</span>
          <input className="deposito-search" type="number" min="1" max="99999" placeholder="00001" disabled={disabled}
            style={{ maxWidth: "none", width: "100%" }} value={comp.puntoVenta} onChange={(e) => set("puntoVenta", e.target.value)} />
        </label>
        <label className="deposito-field" style={{ flex: "0 1 140px" }}>
          <span>Número</span>
          <input className="deposito-search" type="number" min="1" max="99999999" placeholder="00001234" disabled={disabled}
            style={{ maxWidth: "none", width: "100%" }} value={comp.numero} onChange={(e) => set("numero", e.target.value)} />
        </label>
      </div>

      {conIva ? (
        <table className="deposito-items-table" style={{ marginTop: 8, maxWidth: 460 }} aria-label="IVA por alícuota">
          <thead><tr><th scope="col">Alícuota</th><th scope="col" className="numeric">Neto gravado</th><th scope="col" className="numeric">IVA</th></tr></thead>
          <tbody>
            {ALICUOTAS.map((a) => {
              const { neto, iva } = comp.alicuotas[a];
              const calculado = (Math.round(cent(neto) * a / 100) / 100).toFixed(2);
              return (
                <tr key={a}>
                  <td>{String(a).replace(".", ",")} %</td>
                  <td className="numeric"><input aria-label={`Neto ${a}%`} {...num} value={neto} onChange={(e) => setAli(a, "neto", e.target.value)} /></td>
                  <td className="numeric"><input aria-label={`IVA ${a}%`} {...num} value={iva} placeholder={neto ? calculado : ""}
                    title="En blanco se calcula. Si la factura dice otro (por redondeo), escribilo." onChange={(e) => setAli(a, "iva", e.target.value)} /></td>
                </tr>
              );
            })}
          </tbody>
        </table>
      ) : (
        <p className="deposito-footnote" style={{ margin: "6px 0" }}>
          El comprobante {comp.letra} no discrimina IVA: cargá el importe en "No gravado / importe".
        </p>
      )}

      <div className="dev-confirmar" style={{ marginTop: 8 }}>
        {campo(conIva ? "No gravado" : "No gravado / importe", "noGravado")}
        {campo("Exento", "exento")}
        {campo("Impuestos internos", "impuestosInternos")}
      </div>

      <div style={{ marginTop: 8 }}>
        {comp.percepciones.map((x, i) => (
          <div key={i} style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 6, flexWrap: "wrap" }}>
            <select className="deposito-search" aria-label="Tipo de percepción" value={x.tipo} disabled={disabled}
              style={{ width: 170 }} onChange={(e) => setPerc(i, "tipo", e.target.value)}>
              {conIva && <option value="IVA">Percepción IVA</option>}
              <option value="IIBB">Percepción IIBB</option>
            </select>
            {x.tipo === "IIBB" && (
              <select className="deposito-search" aria-label="Provincia de la percepción" value={x.jurisdiccion} disabled={disabled}
                style={{ width: 190 }} onChange={(e) => setPerc(i, "jurisdiccion", e.target.value)}>
                <option value="">Provincia…</option>
                {ficha.provincias.map((pv) => <option key={pv} value={pv}>{pv}</option>)}
              </select>
            )}
            <input aria-label="Importe de la percepción" {...num} value={x.importe} onChange={(e) => setPerc(i, "importe", e.target.value)} />
            <button type="button" className="pill pill--ghost" title="Quitar" disabled={disabled} style={{ padding: "2px 8px", color: "#b91c1c" }}
              onClick={() => setComp((c) => ({ ...c, percepciones: c.percepciones.filter((_, j) => j !== i) }))}>✕</button>
          </div>
        ))}
        <button type="button" className="pill pill--ghost" disabled={disabled}
          onClick={() => setComp((c) => ({ ...c, percepciones: [...c.percepciones, { tipo: conIva ? "IVA" : "IIBB", jurisdiccion: "", importe: "" }] }))}>
          + Percepción
        </button>
      </div>

      <div className="dev-confirmar" style={{ marginTop: 8, alignItems: "flex-end" }}>
        {campo("Total del comprobante", "total")}
        <div style={{ fontSize: ".9rem", paddingBottom: 8, color: comp.total === "" ? "#6b7280" : cierra ? "#166534" : "#b91c1c", fontWeight: 600 }}>
          Lo cargado suma {formatMoney(suma / 100)}
          {comp.total !== "" && (cierra ? " ✓ cierra con el total" : ` · no cierra: diferencia ${formatMoney((cent(comp.total) - suma) / 100)}`)}
        </div>
      </div>
    </fieldset>
  );
}
