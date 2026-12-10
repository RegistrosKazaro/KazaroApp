// client/src/components/ProveedoresDeposito.jsx
//
// Ficha de proveedores (como en Flexxus): CUIT, condición de IVA, Ingresos
// Brutos y contacto. Es la base de la factura de compra y de los pagos.
// No se borran: se desactivan, para no perder lo que ya tienen cargado.
import { useCallback, useEffect, useMemo, useState } from "react";
import { api } from "../api/client";
import { formatMoney } from "../utils/format";
import CuentaProveedor from "./CuentaProveedor";

const VACIO = {
  razonSocial: "", nombreFantasia: "", cuit: "", condicionIva: "", iibbCondicion: "", iibbNumero: "",
  domicilio: "", localidad: "", provincia: "", codigoPostal: "", telefono: "", email: "", contacto: "",
  plazoPagoDias: "", observaciones: "", activo: 1,
};

export default function ProveedoresDeposito() {
  const [datos, setDatos] = useState({ rows: [], condicionesIva: [], condicionesIibb: [], provincias: [] });
  const [ficha, setFicha] = useState(null);         // null = lista; objeto = formulario abierto
  const [buscar, setBuscar] = useState("");
  const [err, setErr] = useState("");
  const [msg, setMsg] = useState("");
  const [ocupado, setOcupado] = useState(false);
  const [cuentaDe, setCuentaDe] = useState(null);   // proveedor con la cuenta corriente abierta

  const cargar = useCallback(async () => {
    try {
      const { data } = await api.get("/deposito/proveedores");
      setDatos(data);
    } catch (e) { setErr(e?.response?.data?.error || e.message); }
  }, []);

  useEffect(() => { cargar(); }, [cargar]);

  const nombreIva = (codigo) => datos.condicionesIva.find((c) => c.codigo === codigo)?.nombre ?? "—";

  const filas = useMemo(() => {
    const q = buscar.trim().toLowerCase();
    const digitos = q.replace(/\D/g, "");
    return datos.rows.filter((p) => !q
      || `${p.razonSocial} ${p.nombreFantasia ?? ""}`.toLowerCase().includes(q)
      || (digitos && p.cuit.replace(/\D/g, "").includes(digitos)));
  }, [datos.rows, buscar]);

  const abrir = (p) => {
    setErr(""); setMsg("");
    // Los null de la base pasan a "" para que los inputs queden controlados.
    setFicha(p ? Object.fromEntries(Object.entries({ ...VACIO, ...p }).map(([k, v]) => [k, v ?? ""])) : { ...VACIO });
  };

  const guardar = async (e) => {
    e.preventDefault();
    setErr(""); setOcupado(true);
    try {
      if (ficha.id) await api.put(`/deposito/proveedores/${ficha.id}`, ficha);
      else await api.post("/deposito/proveedores", ficha);
      setMsg(`Proveedor "${ficha.razonSocial.trim()}" guardado.`);
      setFicha(null);
      await cargar();
    } catch (e2) { setErr(e2?.response?.data?.error || e2.message); } finally { setOcupado(false); }
  };

  const campo = (clave, etiqueta, props = {}) => (
    <label className="deposito-field">
      <span>{etiqueta}</span>
      <input className="deposito-search" style={{ maxWidth: "none", width: "100%" }} value={ficha[clave]}
        onChange={(e) => setFicha((f) => ({ ...f, [clave]: e.target.value }))} {...props} />
    </label>
  );

  const opciones = (clave, etiqueta, lista, requerido = false) => (
    <label className="deposito-field">
      <span>{etiqueta}</span>
      <select className="deposito-search" style={{ maxWidth: "none", width: "100%" }} value={ficha[clave]} required={requerido}
        onChange={(e) => setFicha((f) => ({ ...f, [clave]: e.target.value }))}>
        <option value="">—</option>
        {lista.map(([valor, texto]) => <option key={valor} value={valor}>{texto}</option>)}
      </select>
    </label>
  );

  // ===== Cuenta corriente =====
  if (cuentaDe) {
    const cond = datos.condicionesIva.find((c) => c.codigo === cuentaDe.condicionIva);
    const ficha = { ...cuentaDe, condicionNombre: cond?.nombre ?? "",
      letras: cond?.letras.length ? cond.letras : ["A", "M", "B", "C", "E"], provincias: datos.provincias };
    return <CuentaProveedor ficha={ficha} onVolver={() => { setCuentaDe(null); cargar(); }} />;
  }

  // ===== Formulario =====
  if (ficha) {
    return (
      <form onSubmit={guardar}>
        <div className="dep-topbar">
          <h2 className="deposito-title">{ficha.id ? `Editar: ${ficha.razonSocial}` : "Nuevo proveedor"}</h2>
          <div className="deposito-header-actions">
            <button type="button" className="pill pill--ghost" onClick={() => setFicha(null)}>Volver</button>
            <button type="submit" className="pill" disabled={ocupado}>Guardar</button>
          </div>
        </div>
        {err && <div className="state error deposito-state">{err}</div>}

        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(240px, 1fr))", gap: 12, marginTop: 12 }}>
          {campo("razonSocial", "Razón social *", { required: true })}
          {campo("nombreFantasia", "Nombre de fantasía")}
          {campo("cuit", "CUIT *", { required: true, placeholder: "30-12345678-1", inputMode: "numeric" })}
          {opciones("condicionIva", "Condición frente al IVA *",
            datos.condicionesIva.map((c) => [c.codigo, c.nombre]), true)}
          {opciones("iibbCondicion", "Ingresos Brutos", datos.condicionesIibb.map((c) => [c, c]))}
          {campo("iibbNumero", "N° de Ingresos Brutos")}
          {campo("domicilio", "Domicilio")}
          {campo("localidad", "Localidad")}
          {opciones("provincia", "Provincia", datos.provincias.map((p) => [p, p]))}
          {campo("codigoPostal", "Código postal")}
          {campo("telefono", "Teléfono", { type: "tel" })}
          {campo("email", "Mail", { type: "email" })}
          {campo("contacto", "Persona de contacto")}
          {campo("plazoPagoDias", "Plazo de pago (días)", { type: "number", min: 0, max: 365 })}
          {campo("observaciones", "Observaciones")}
        </div>

        {ficha.id && (
          <label className="deposito-field" style={{ flexDirection: "row", alignItems: "center", gap: 8, marginTop: 12 }}>
            <input type="checkbox" checked={!!Number(ficha.activo)}
              onChange={(e) => setFicha((f) => ({ ...f, activo: e.target.checked ? 1 : 0 }))} />
            <span>Activo (si lo destildás no aparece para cargar remitos nuevos; no se borra nada)</span>
          </label>
        )}
      </form>
    );
  }

  // ===== Lista =====
  return (
    <div>
      <div className="dep-topbar">
        <h2 className="deposito-title">Proveedores</h2>
        <button type="button" className="pill" onClick={() => abrir(null)}>Nuevo proveedor</button>
      </div>
      <p className="deposito-footnote">
        La ficha de cada proveedor. El CUIT se controla con el dígito verificador y no se puede repetir.
        La condición de IVA dice qué factura nos tiene que hacer: Responsable Inscripto → A (o M); Monotributo, Exento o No alcanzado → C.
      </p>
      {err && <div className="state error deposito-state">{err}</div>}
      {msg && <div className="state deposito-state">{msg}</div>}

      <input className="deposito-search" type="search" value={buscar} placeholder="Buscar por nombre o CUIT…"
        onChange={(e) => setBuscar(e.target.value)} style={{ margin: "12px 0", width: 320, maxWidth: "100%" }} />

      {filas.length === 0 ? (
        <div className="deposito-footnote">{buscar ? "Ningún proveedor coincide." : "Todavía no hay proveedores cargados."}</div>
      ) : (
        <table className="deposito-table" aria-label="Proveedores">
          <thead>
            <tr><th scope="col">Razón social</th><th scope="col">CUIT</th><th scope="col">IVA</th>
              <th scope="col">Contacto</th><th scope="col">Estado</th>
              <th scope="col" className="deposito-th--numeric" title="Lo facturado menos las notas de crédito">Saldo</th><th /></tr>
          </thead>
          <tbody>
            {filas.map((p) => (
              <tr key={p.id} style={p.activo ? undefined : { opacity: 0.55 }}>
                <td>{p.razonSocial}{p.nombreFantasia && <div className="deposito-footnote">{p.nombreFantasia}</div>}</td>
                <td className="mono">{p.cuit}</td>
                <td>{nombreIva(p.condicionIva)}</td>
                <td>{[p.contacto, p.telefono, p.email].filter(Boolean).join(" · ") || "—"}</td>
                <td>{p.activo ? "Activo" : "Inactivo"}</td>
                <td className="deposito-td--numeric">{p.saldo ? formatMoney(p.saldo) : "—"}</td>
                <td>
                  <div className="deposito-header-actions" style={{ justifyContent: "flex-end", flexWrap: "nowrap" }}>
                    <button type="button" className="pill pill--ghost" onClick={() => { setMsg(""); setCuentaDe(p); }}>Cuenta</button>
                    <button type="button" className="pill pill--ghost" onClick={() => abrir(p)}>Editar</button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
