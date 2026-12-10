// Cuenta corriente con el proveedor (parte 3c): muestra el saldo y carga notas
// de crédito/débito con los mismos controles fiscales que la factura.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

vi.mock("../api/client", () => ({ api: { get: vi.fn(), post: vi.fn() } }));

import { api } from "../api/client";
import CuentaProveedor from "./CuentaProveedor";

const FICHA = { id: 3, razonSocial: "QUIMICA DEL SUR", cuit: "30-12345678-1", condicionIva: 1,
  condicionNombre: "IVA Responsable Inscripto", letras: ["A", "M"], provincias: ["Córdoba"] };

const CUENTA = { saldo: 1089, movimientos: [
  { id: 1, tipo: "FC", tipoNombre: "Factura", fecha: "2026-11-01", numero: "A 00001-00000050", remitos: "R-1",
    debe: 1210, haber: 0, saldo: 1210, vencimiento: "2026-12-01" },
  { id: 2, tipo: "NC", tipoNombre: "Nota de crédito", fecha: "2026-11-05", numero: "A 00001-00000007", observaciones: "devolución",
    debe: 0, haber: 121, saldo: 1089, vencimiento: null },
] };

beforeEach(() => {
  vi.clearAllMocks();
  api.get.mockResolvedValue({ data: CUENTA });
  api.post.mockResolvedValue({ data: { id: 9, numero: "A 00001-00000008" } });
});

describe("Cuenta corriente del proveedor", () => {
  it("muestra los comprobantes con debe, haber y lo que le debemos", async () => {
    render(<CuentaProveedor ficha={FICHA} onVolver={() => {}} />);
    expect(await screen.findByText(/Le debemos/)).toBeTruthy();
    const tabla = screen.getByRole("table", { name: "Cuenta corriente" });
    expect(within(tabla).getByText("Remito R-1")).toBeTruthy();
    expect(within(tabla).getByText("devolución")).toBeTruthy();
    expect(api.get).toHaveBeenCalledWith("/deposito/proveedores/3/cuenta");
  });

  it("carga una nota de crédito sólo si tiene motivo y el total cierra", async () => {
    const user = userEvent.setup();
    render(<CuentaProveedor ficha={FICHA} onVolver={() => {}} />);
    await user.click(await screen.findByRole("button", { name: /Cargar nota/ }));

    const guardar = screen.getByRole("button", { name: "Guardar nota" });
    await user.type(screen.getByPlaceholderText("00001"), "1");
    await user.type(screen.getByPlaceholderText("00001234"), "8");
    await user.type(screen.getByLabelText("Neto 21%"), "100");
    await user.type(screen.getByLabelText("Total del comprobante"), "121");
    expect(guardar.disabled).toBe(true);   // falta el motivo

    await user.type(screen.getByPlaceholderText(/devolución, diferencia/), "devolución de 2 bidones");
    expect(guardar.disabled).toBe(false);
    await user.click(guardar);

    await waitFor(() => expect(api.post).toHaveBeenCalled());
    const [url, body] = api.post.mock.calls[0];
    expect(url).toBe("/deposito/proveedores/3/notas");
    expect(body).toMatchObject({ tipo: "NC", observaciones: "devolución de 2 bidones",
      comprobante: { letra: "A", puntoVenta: 1, numero: 8, total: 121 } });
    expect(await screen.findByText(/Nota de crédito A 00001-00000008 cargada/)).toBeTruthy();
  });
});
