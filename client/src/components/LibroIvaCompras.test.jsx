// Libro IVA compras (parte 3e): muestra el mes con el IVA por alícuota y lo descarga.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

vi.mock("../api/client", () => ({ api: { get: vi.fn() } }));

import { api } from "../api/client";
import LibroIvaCompras from "./LibroIvaCompras";

const LIBRO = {
  periodo: "2026-12", alicuotas: [21],
  resumen: [{ alicuota: 21, neto: 900, iva: 189 }],
  totales: { neto: 900, iva: 189, noGravado: 0, exento: 0, percIva: 30, percIibb: 0, internos: 0, total: 1119 },
  filas: [
    { id: 1, fecha: "2026-12-02", tipo: "FC", tipoNombre: "Factura", codigoArca: 1, numero: "A 00003-00001234", cuit: "30123456781",
      razonSocial: "QUIMICA DEL SUR", netos: { 21: 1000 }, ivas: { 21: 210 }, noGravado: 0, exento: 0, percIva: 30, percIibb: 0, internos: 0, total: 1240 },
    { id: 2, fecha: "2026-12-05", tipo: "NC", tipoNombre: "Nota de crédito", codigoArca: 3, numero: "A 00003-00000007", cuit: "30123456781",
      razonSocial: "QUIMICA DEL SUR", netos: { 21: -100 }, ivas: { 21: -21 }, noGravado: 0, exento: 0, percIva: 0, percIibb: 0, internos: 0, total: -121 },
  ],
};

beforeEach(() => {
  vi.clearAllMocks();
  api.get.mockResolvedValue({ data: LIBRO });
  globalThis.URL.createObjectURL = vi.fn(() => "blob:x");
  globalThis.URL.revokeObjectURL = vi.fn();
});

describe("Libro IVA compras", () => {
  it("pide el mes, muestra el crédito fiscal y sólo las columnas con datos", async () => {
    render(<LibroIvaCompras />);
    const tabla = await screen.findByRole("table", { name: "Libro IVA compras" });
    expect(api.get).toHaveBeenCalledWith("/deposito/libro-iva-compras", { params: { periodo: expect.stringMatching(/^\d{4}-\d{2}$/) } });
    expect(within(tabla).getByText("Neto 21%")).toBeTruthy();
    expect(within(tabla).getByText("Percep. IVA")).toBeTruthy();
    expect(within(tabla).queryByText("Exento")).toBeNull();
    expect(within(tabla).getByText(/cód\. 3/)).toBeTruthy();
    expect(screen.getByText("Crédito fiscal (IVA)")).toBeTruthy();
  });

  it("descarga el archivo para el contador con la NC en negativo", async () => {
    const user = userEvent.setup();
    let contenido = "";
    const BlobReal = globalThis.Blob;
    globalThis.Blob = class extends BlobReal { constructor(partes, o) { super(partes, o); contenido = partes.join(""); } };
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    render(<LibroIvaCompras />);
    await user.click(await screen.findByRole("button", { name: "Descargar para el contador" }));
    globalThis.Blob = BlobReal;
    expect(click).toHaveBeenCalled();
    const lineas = contenido.replace("﻿", "").split("\r\n");
    expect(lineas[0]).toContain('"Cód. ARCA"');
    expect(lineas[2]).toContain(";-121");
    expect(lineas[3]).toContain('"TOTAL"');
    expect(lineas[3]).toContain(";1119");
  });
});
