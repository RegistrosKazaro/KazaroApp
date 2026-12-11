// Marcas y unidades (parte 6): listar, agregar y desactivar.
import { it, expect, vi, beforeEach } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

vi.mock("../api/client", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn() } }));
import { api } from "../api/client";
import MarcasUnidadesDeposito from "./MarcasUnidadesDeposito";

beforeEach(() => {
  vi.clearAllMocks();
  api.get.mockImplementation(async (url) => ({ data: { rows: url.endsWith("/marcas")
    ? [{ id: 1, codigo: null, nombre: "Ayudín", activo: 1, insumos: 3 }]
    : [{ id: 9, codigo: "LT", nombre: "Litro", activo: 1, insumos: 0 }] } }));
  api.post.mockResolvedValue({ data: { id: 2 } });
  api.put.mockResolvedValue({ data: {} });
});

it("agrega una marca y desactiva una unidad", async () => {
  render(<MarcasUnidadesDeposito />);
  const marcas = await screen.findByRole("table", { name: "Marcas" });
  expect(within(marcas).getByText("Ayudín")).toBeInTheDocument();

  await userEvent.type(screen.getByLabelText("Nombre de la nueva marca"), "Procter");
  await userEvent.click(screen.getAllByRole("button", { name: "Agregar" })[0]);
  expect(api.post).toHaveBeenCalledWith("/deposito/catalogos/marcas", { nombre: "Procter", codigo: "" });
  expect(await screen.findByText('Marca "Procter" agregada.')).toBeInTheDocument();

  const unidades = screen.getByRole("table", { name: "Unidades de medida" });
  await userEvent.click(within(unidades).getByRole("button", { name: "Desactivar" }));
  expect(api.put).toHaveBeenCalledWith("/deposito/catalogos/unidades/9", { activo: false });
});
