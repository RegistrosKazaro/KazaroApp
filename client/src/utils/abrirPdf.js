import { api } from "../api/client";

// La pestaña se abre antes de pedir el PDF: si se abre después, el navegador la bloquea.
export async function abrirPdf(url) {
  const ventana = window.open("", "_blank");
  try {
    const { data } = await api.get(url, { responseType: "blob" });
    const blobUrl = URL.createObjectURL(new Blob([data], { type: "application/pdf" }));
    if (ventana) ventana.location.href = blobUrl; else window.open(blobUrl, "_blank");
  } catch (e) {
    ventana?.close();
    throw e;
  }
}
