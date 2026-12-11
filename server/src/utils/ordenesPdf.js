// Orden de pago y orden de compra impresas (para el proveedor y para el archivo).
import PDFDocument from "pdfkit";

const plata = (n) => new Intl.NumberFormat("es-AR", { style: "currency", currency: "ARS" }).format(Number(n || 0));
const dia = (d) => (/^\d{4}-\d{2}-\d{2}/.test(String(d ?? "")) ? String(d).slice(0, 10).split("-").reverse().join("/") : "");

const cuitConGuiones = (c) => String(c || "").replace(/^(\d{2})(\d{8})(\d)$/, "$1-$2-$3");

// Arma un A4 con encabezado (empresa, título, fechas) y bloque del proveedor; `cuerpo` dibuja el resto.
function documento({ empresa, titulo, fechas, proveedor, cuerpo }) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: "A4", margin: 40 });
    const partes = [];
    doc.on("data", (c) => partes.push(c));
    doc.on("end", () => resolve(Buffer.concat(partes)));
    doc.on("error", reject);
    const ancho = doc.page.width - 80;

    doc.font("Helvetica-Bold").fontSize(16).text(empresa || "", 40, 40);
    doc.fontSize(14).text(titulo, 40, 40, { width: ancho, align: "right" });
    doc.font("Helvetica").fontSize(10).text(fechas.filter(Boolean).join("   "), 40, 60, { width: ancho, align: "right" });
    doc.moveTo(40, 80).lineTo(40 + ancho, 80).stroke();

    doc.font("Helvetica-Bold").fontSize(11).text("Proveedor", 40, 92);
    doc.font("Helvetica").fontSize(10)
      .text(proveedor?.razonSocial || "")
      .text([`CUIT ${cuitConGuiones(proveedor?.cuit)}`, proveedor?.condicionNombre].filter(Boolean).join(" · "));

    // Tabla de columnas fijas: texto a la izquierda, importes a la derecha.
    const tabla = (tituloTabla, cols, filas) => {
      doc.moveDown(1).font("Helvetica-Bold").fontSize(11).text(tituloTabla, 40);
      let y = doc.y + 4;
      const fila = (vals, negrita) => {
        doc.font(negrita ? "Helvetica-Bold" : "Helvetica").fontSize(9);
        let x = 40;
        cols.forEach((c, i) => {
          doc.text(String(vals[i] ?? ""), x + 2, y, { width: c.w - 4, align: c.der ? "right" : "left", lineBreak: false, ellipsis: true });
          x += c.w;
        });
        y += 16;
        if (y > doc.page.height - 120) { doc.addPage(); y = 40; }
      };
      fila(cols.map((c) => c.t), true);
      doc.moveTo(40, y - 3).lineTo(40 + ancho, y - 3).lineWidth(0.5).stroke();
      filas.forEach((f) => fila(f));
      doc.x = 40; doc.y = y;
    };
    const total = (t) => doc.moveDown(0.5).font("Helvetica-Bold").fontSize(12).text(t, 40, doc.y, { width: ancho, align: "right" });
    const nota = (t) => t && doc.moveDown(0.5).font("Helvetica").fontSize(9).text(t, 40, doc.y, { width: ancho });
    const sello = (t) => t && doc.moveDown(0.5).font("Helvetica-Bold").fontSize(12).fillColor("#b00020")
      .text(t, 40, doc.y, { width: ancho }).fillColor("black");
    // Firmas al pie, en dos columnas.
    const firmas = (izq, der) => {
      if (doc.y + 70 > doc.page.height - 60) doc.addPage();
      const yf = Math.max(doc.y + 70, doc.page.height - 130);
      doc.font("Helvetica").fontSize(9);
      [[40, izq], [320, der]].forEach(([x, t]) => {
        doc.moveTo(x, yf).lineTo(x + 235, yf).lineWidth(0.5).stroke();
        doc.text(t, x, yf + 4, { width: 235, align: "center" });
      });
    };
    cuerpo({ tabla, total, nota, sello, firmas });
    doc.end();
  });
}

export function ordenPagoPdfBuffer(op) {
  return documento({
    empresa: op.empresa, titulo: `ORDEN DE PAGO ${op.numero}`, fechas: [`Fecha: ${dia(op.fecha)}`], proveedor: op.proveedor,
    cuerpo: ({ tabla, total, nota, sello, firmas }) => {
      tabla("Comprobantes que se cancelan",
        [{ t: "Comprobante", w: 200 }, { t: "Fecha", w: 80 }, { t: "Total", w: 117, der: true }, { t: "Se paga", w: 118, der: true }],
        [
          ...op.imputaciones.map((x) => [`${x.tipoNombre} ${x.numero}`, dia(x.fecha), plata(x.total), plata(x.importe)]),
          ...(op.aCuenta > 0 ? [["A cuenta (sin comprobante)", "", "", plata(op.aCuenta)]] : []),
        ]);
      tabla("Medios de pago",
        [{ t: "Medio", w: 110 }, { t: "Banco", w: 140 }, { t: "Número", w: 110 }, { t: "Cobro", w: 70 }, { t: "Importe", w: 85, der: true }],
        op.medios.map((m) => [m.medioNombre, m.banco || "", m.numero || "", dia(m.fechaCobro), plata(m.importe)]));
      total(`TOTAL PAGADO: ${plata(op.total)}`);
      nota(op.observaciones && `Observaciones: ${op.observaciones}`);
      sello(op.anulado && `ANULADA${op.anulado.motivo ? `: ${op.anulado.motivo}` : ""}`);
      firmas(`Emitió${op.usuario ? `: ${op.usuario}` : ""}`, "Recibí conforme — firma, aclaración y DNI");
    },
  });
}

/** Orden de compra para mandarle al proveedor. No muestra lo recibido: eso es interno. */
export function ordenCompraPdfBuffer(oc) {
  const conPrecio = oc.items.some((x) => x.precioUnitario != null);
  return documento({
    empresa: oc.empresa, titulo: `ORDEN DE COMPRA ${oc.numero}`, proveedor: { razonSocial: oc.proveedor, cuit: oc.cuit },
    fechas: [`Fecha: ${dia(oc.fecha)}`, oc.entregaEstimada && `Entrega: ${dia(oc.entregaEstimada)}`],
    cuerpo: ({ tabla, total, nota, sello, firmas }) => {
      tabla("Insumos pedidos",
        conPrecio
          ? [{ t: "Código", w: 70 }, { t: "Insumo", w: 215 }, { t: "Cantidad", w: 60, der: true }, { t: "Precio unit.", w: 85, der: true }, { t: "Subtotal", w: 85, der: true }]
          : [{ t: "Código", w: 90 }, { t: "Insumo", w: 335 }, { t: "Cantidad", w: 90, der: true }],
        oc.items.map((x) => conPrecio
          ? [x.codigo || "", x.nombre, x.cantidad, x.precioUnitario != null ? plata(x.precioUnitario) : "—",
            x.precioUnitario != null ? plata(x.cantidad * x.precioUnitario) : "—"]
          : [x.codigo || "", x.nombre, x.cantidad]));
      if (oc.totalEstimado != null) total(`TOTAL ESTIMADO: ${plata(oc.totalEstimado)}`);
      nota(oc.observaciones && `Observaciones: ${oc.observaciones}`);
      sello(oc.estado === "anulada" && `ANULADA${oc.motivoCierre ? `: ${oc.motivoCierre}` : ""}`);
      firmas(`Emitió${oc.usuario ? `: ${oc.usuario}` : ""}`, "Autorizó — firma y aclaración");
    },
  });
}
