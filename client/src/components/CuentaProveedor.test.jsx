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
    await user.click(await screen.findByRole("button", { name: /Cargar factura sin remito \/ nota/ }));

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

  it("carga una factura sin remito (flete) con su concepto", async () => {
    const user = userEvent.setup();
    api.post.mockResolvedValueOnce({ data: { id: 9, numero: "A 00001-00000009" } });
    render(<CuentaProveedor ficha={FICHA} onVolver={() => {}} />);
    await user.click(await screen.findByRole("button", { name: /Cargar factura sin remito \/ nota/ }));
    await user.selectOptions(screen.getByRole("combobox", { name: "Tipo" }), "FC");
    expect(screen.getByText(/no mueve stock/)).toBeTruthy();
    await user.type(screen.getByPlaceholderText("00001"), "1");
    await user.type(screen.getByPlaceholderText("00001234"), "9");
    await user.type(screen.getByLabelText("Neto 21%"), "100");
    await user.type(screen.getByLabelText("Total del comprobante"), "121");
    await user.type(screen.getByLabelText("Concepto"), "flete");
    await user.click(screen.getByRole("button", { name: "Guardar factura" }));
    await waitFor(() => expect(api.post).toHaveBeenCalled());
    expect(api.post.mock.calls.at(-1)[1]).toMatchObject({ tipo: "FC", observaciones: "flete" });
    expect(await screen.findByText(/Factura A 00001-00000009 cargada/)).toBeTruthy();
  });

  it("registra un pago con transferencia, lo reparte a la factura impaga y marca la vencida", async () => {
    const user = userEvent.setup();
    api.get.mockResolvedValue({ data: { ...CUENTA, movimientos: [
      { ...CUENTA.movimientos[0], pendiente: 1210, vencido: true }, CUENTA.movimientos[1]] } });
    api.post.mockResolvedValue({ data: { id: 4, numero: "OP 00000004", total: 1000 } });
    render(<CuentaProveedor ficha={FICHA} onVolver={() => {}} />);
    const tabla = await screen.findByRole("table", { name: "Cuenta corriente" });
    expect(within(tabla).getByText(/vencida/)).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Registrar pago" }));
    await user.type(screen.getByLabelText("Importe"), "1000");
    await user.type(screen.getByLabelText("N° de operación"), "OPE-9");
    await user.click(screen.getByRole("button", { name: "Repartir desde la más vieja" }));
    expect(screen.getByLabelText("Importe a A 00001-00000050").value).toBe("1000");
    await user.click(screen.getByRole("button", { name: "Guardar pago" }));

    await waitFor(() => expect(api.post).toHaveBeenCalled());
    const [url, body] = api.post.mock.calls[0];
    expect(url).toBe("/deposito/proveedores/3/pagos");
    expect(body.medios[0]).toMatchObject({ medio: "transferencia", importe: "1000", numero: "OPE-9" });
    expect(body.imputaciones).toEqual([{ facturaId: 1, importe: "1000" }]);
    expect(await screen.findByText(/Pago OP 00000004/)).toBeTruthy();
  });
});
