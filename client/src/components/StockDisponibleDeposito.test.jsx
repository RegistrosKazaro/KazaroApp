// Stock disponible (parte 5): primero lo que falta, y de qué pedidos sale el número.
import { it, expect, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

vi.mock("../api/client", () => ({ api: { get: vi.fn(async (url) => {
  if (url === "/deposito/stock-disponible") return { data: { rows: [
    { productoId: 1, codigo: "A", nombre: "Bolsas", stock: 50, comprometido: 10, porConfirmar: 0, pedidos: 1, disponible: 40, dudoso: false },
    { productoId: 2, codigo: "B", nombre: "Lavandina", stock: 5, comprometido: 8, porConfirmar: 3, pedidos: 2, disponible: -3, dudoso: false },
    { productoId: 3, codigo: "C", nombre: "Sin pedir", stock: 9, comprometido: 0, porConfirmar: 0, pedidos: 0, disponible: 9, dudoso: false },
  ] } };
  if (url === "/deposito/stock-disponible/2") return { data: { rows: [
    { pedidoId: 77, numero: "0000077", servicio: "Hospital", fecha: "2026-12-01 10:00:00", status: "preparing", comprometido: 8, porConfirmar: 0 },
  ] } };
  return { data: {} };
}) } }));

import StockDisponibleDeposito from "./StockDisponibleDeposito";

it("ordena por lo que falta, oculta lo que no tiene pedidos y muestra los pedidos del insumo", async () => {
  render(<StockDisponibleDeposito />);
  const tabla = await screen.findByRole("table", { name: "Stock disponible" });
  const filas = within(tabla).getAllByRole("row").slice(1);
  expect(filas.map((f) => within(f).getAllByRole("cell")[1].textContent)).toEqual(["Lavandina", "Bolsas"]);
  expect(screen.getByText("1 insumo con más pedido que stock.")).toBeInTheDocument();

  await userEvent.click(screen.getByRole("button", { name: "Ver pedidos (2)" }));
  expect(await screen.findByText("#0000077")).toBeInTheDocument();
  expect(screen.getByText("Hospital")).toBeInTheDocument();

  await userEvent.click(screen.getByRole("checkbox"));
  expect(screen.getByText("Sin pedir")).toBeInTheDocument();
});
