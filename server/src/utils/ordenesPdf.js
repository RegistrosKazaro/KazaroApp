// Orden de pago a proveedor impresa (para el proveedor y para el archivo).
import PDFDocument from "pdfkit";

const plata = (n) => new Intl.NumberFormat("es-AR", { style: "currency", currency: "ARS" }).format(Number(n || 0));
const dia = (d) => (/^\d{4}-\d{2}-\d{2}/.test(String(d ?? "")) ? String(d).slice(0, 10).split("-").reverse().join("/") : "");

export function ordenPagoPdfBuffer(op) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: "A4", margin: 40 });
    const partes = [];
    doc.on("data", (c) => partes.push(c));
    doc.on("end", () => resolve(Buffer.concat(partes)));
    doc.on("error", reject);
    const ancho = doc.page.width - 80;

    doc.font("Helvetica-Bold").fontSize(16).text(op.empresa || "", 40, 40);
    doc.fontSize(14).text(`ORDEN DE PAGO ${op.numero}`, 40, 40, { width: ancho, align: "right" });
    doc.font("Helvetica").fontSize(10).text(`Fecha: ${dia(op.fecha)}`, 40, 60, { width: ancho, align: "right" });
    doc.moveTo(40, 80).lineTo(40 + ancho, 80).stroke();

    doc.font("Helvetica-Bold").fontSize(11).text("Proveedor", 40, 92);
    doc.font("Helvetica").fontSize(10)
      .text(op.proveedor?.razonSocial || "")
      .text(`CUIT ${String(op.proveedor?.cuit || "").replace(/^(\d{2})(\d{8})(\d)$/, "$1-$2-$3")} · ${op.proveedor?.condicionNombre || ""}`);

    // Tabla de columnas fijas: texto a la izquierda, importes a la derecha.
    const tabla = (titulo, cols, filas) => {
      doc.moveDown(1).font("Helvetica-Bold").fontSize(11).text(titulo, 40);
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

    tabla("Comprobantes que se cancelan",
      [{ t: "Comprobante", w: 200 }, { t: "Fecha", w: 80 }, { t: "Total", w: 117, der: true }, { t: "Se paga", w: 118, der: true }],
      [
        ...op.imputaciones.map((x) => [`${x.tipoNombre} ${x.numero}`, dia(x.fecha), plata(x.total), plata(x.importe)]),
        ...(op.aCuenta > 0 ? [["A cuenta (sin comprobante)", "", "", plata(op.aCuenta)]] : []),
      ]);

    tabla("Medios de pago",
      [{ t: "Medio", w: 110 }, { t: "Banco", w: 140 }, { t: "Número", w: 110 }, { t: "Cobro", w: 70 }, { t: "Importe", w: 85, der: true }],
      op.medios.map((m) => [m.medioNombre, m.banco || "", m.numero || "", dia(m.fechaCobro), plata(m.importe)]));

    doc.moveDown(0.5).font("Helvetica-Bold").fontSize(12).text(`TOTAL PAGADO: ${plata(op.total)}`, 40, doc.y, { width: ancho, align: "right" });
    if (op.observaciones) doc.moveDown(0.5).font("Helvetica").fontSize(9).text(`Observaciones: ${op.observaciones}`, 40, doc.y, { width: ancho });
    if (op.anulado) {
      doc.moveDown(0.5).font("Helvetica-Bold").fontSize(12).fillColor("#b00020")
        .text(`ANULADA${op.anulado.motivo ? `: ${op.anulado.motivo}` : ""}`, 40, doc.y, { width: ancho }).fillColor("black");
    }

    // Firmas al pie: quien paga y quien recibe.
    const yFirma = Math.max(doc.y + 70, doc.page.height - 130);
    if (yFirma > doc.page.height - 60) doc.addPage();
    const yf = Math.min(yFirma, doc.page.height - 130);
    doc.font("Helvetica").fontSize(9);
    [[40, `Emitió${op.usuario ? `: ${op.usuario}` : ""}`], [320, "Recibí conforme — firma, aclaración y DNI"]].forEach(([x, t]) => {
      doc.moveTo(x, yf).lineTo(x + 235, yf).lineWidth(0.5).stroke();
      doc.text(t, x, yf + 4, { width: 235, align: "center" });
    });
    doc.end();
  });
}
