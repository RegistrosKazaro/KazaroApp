// Órdenes de compra (parte 4): crear una orden y ver lo recibido y lo pendiente.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

vi.mock("../api/client", () => ({ api: { get: vi.fn(), post: vi.fn() } }));

import { api } from "../api/client";
import OrdenesCompraDeposito from "./OrdenesCompraDeposito";

const ORDEN = { id: 5, numero: "OC 00000005", fecha: "2026-12-10", entregaEstimada: "2026-12-01", estado: "abierta", entrega: "parcial",
  proveedor: "QUIMICA DEL SUR", cuit: "30-12345678-1", remitos: [{ id: 1, numero: "R-1", fecha: "2026-12-10", estado: "cargado" }],
  items: [{ productoId: 7, nombre: "Lavandina", codigo: "LAV", cantidad: 100, recibido: 60, pendiente: 40, precioUnitario: 50 }], totalEstimado: 5000 };

beforeEach(() => {
  vi.clearAllMocks();
  api.get.mockImplementation(async (url) => {
    if (url === "/deposito/ordenes-compra") return { data: { rows: [ORDEN] } };
    if (url === "/deposito/ordenes-compra/5") return { data: ORDEN };
    if (url === "/deposito/proveedores") return { data: { rows: [{ id: 3, razonSocial: "QUIMICA DEL SUR", cuit: "30-12345678-1", activo: 1 }] } };
    if (url === "/deposito/productos") return { data: [{ id: 7, name: "Lavandina", code: "LAV", stock: 10 }] };
    return { data: {} };
  });
  api.post.mockResolvedValue({ data: { id: 6, numero: "OC 00000006" } });
});

describe("Órdenes de compra", () => {
  it("lista las abiertas, marca la atrasada y muestra lo que falta en el detalle", async () => {
    const user = userEvent.setup();
    render(<OrdenesCompraDeposito />);
    const tabla = await screen.findByRole("table", { name: "Órdenes de compra" });
    expect(within(tabla).getByText("Llegó una parte")).toBeTruthy();
    expect(within(tabla).getByText(/atrasada/)).toBeTruthy();
    await user.click(within(tabla).getByRole("button", { name: "Ver" }));
    const det = await screen.findByRole("table", { name: "Insumos de la orden" });
    expect(within(det).getByText("40")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Cerrar sin esperar el resto" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Anular" })).toBeNull();
  });

  it("crea una orden con proveedor, insumo y cantidad", async () => {
    const user = userEvent.setup();
    render(<OrdenesCompraDeposito />);
    await user.click(await screen.findByRole("button", { name: "Nueva orden" }));
    const crear = screen.getByRole("button", { name: "Crear orden" });
    await user.selectOptions(await screen.findByRole("combobox"), "3");
    await user.type(screen.getByPlaceholderText(/Agregar insumo/), "lav");
    await user.click(await screen.findByRole("button", { name: /Lavandina/ }));
    expect(crear.disabled).toBe(true);   // falta la cantidad
    await user.type(screen.getByLabelText("Cantidad de Lavandina"), "100");
    await user.type(screen.getByLabelText("Precio de Lavandina"), "50");
    expect(screen.getByText(/Total estimado/)).toBeTruthy();
    await user.click(crear);
    await waitFor(() => expect(api.post).toHaveBeenCalled());
    const [url, body] = api.post.mock.calls[0];
    expect(url).toBe("/deposito/ordenes-compra");
    expect(body).toMatchObject({ proveedorId: 3, items: [{ productoId: 7, cantidad: 100, precioUnitario: "50" }] });
    expect(await screen.findByText("Orden OC 00000006 creada.")).toBeTruthy();
  });
});
