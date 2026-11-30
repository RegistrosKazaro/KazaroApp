// "Asignar servicios": la lista aparece sin escribir y dice quién tiene cada uno.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";

vi.mock("../api/client", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() } }));
vi.mock("../hooks/useAuth", () => ({ useAuth: () => ({ user: { roles: ["admin"], username: "admin" }, loading: false }) }));

import { api } from "../api/client";
import AdminPanel from "./AdminPanel";

let asignaciones;

beforeEach(() => {
  vi.clearAllMocks();
  // "904.0": así quedaron guardados algunos servicios.
  asignaciones = [{ id: 7, EmpleadoID: 2, ServicioID: "904.0", supervisor_username: "Ana Paz", service_name: "ESCUELA SUR" }];
  api.get.mockImplementation((url) => Promise.resolve({
    data: url.includes("/admin/supervisors") ? [{ id: 1, username: "Luis Gil" }, { id: 2, username: "Ana Paz" }]
      : url.includes("/admin/services-all") ? [{ id: 36, name: "CLÍNICA NORTE" }, { id: 904, name: "ESCUELA SUR" }]
      : url.includes("/admin/assignments") ? asignaciones
      : [],
  }));
});

const abrir = async () => {
  render(<MemoryRouter initialEntries={["/app/admin?tab=services"]}><AdminPanel /></MemoryRouter>);
  await screen.findByText("CLÍNICA NORTE");
  return userEvent.setup({ delay: null });
};

describe("Asignar servicios", () => {
  it("muestra los libres sin escribir nada, y no deja asignar sin supervisor", async () => {
    await abrir();
    expect(screen.queryByText("ESCUELA SUR")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Asignar CLÍNICA NORTE" })).toBeDisabled();
  });

  it("en Todos dice quién tiene cada servicio y no ofrece asignarlo", async () => {
    const user = await abrir();
    await user.click(screen.getByRole("button", { name: /Todos los servicios/ }));
    const fila = screen.getByText("ESCUELA SUR").closest(".list-row");
    expect(within(fila).getByText("Lo tiene Ana Paz")).toBeInTheDocument();
    expect(within(fila).queryByRole("button")).not.toBeInTheDocument();
  });

  it("busca sin importar acentos", async () => {
    const user = await abrir();
    await user.type(screen.getByLabelText("Buscar servicio"), "clinica");
    expect(screen.getByText("CLÍNICA NORTE")).toBeInTheDocument();
  });

  it("asigna al supervisor elegido y actualiza la lista", async () => {
    const user = await abrir();
    api.post.mockImplementation(async () => {
      asignaciones = [...asignaciones, { id: 8, EmpleadoID: 1, ServicioID: 36, supervisor_username: "Luis Gil", service_name: "CLÍNICA NORTE" }];
    });
    await user.selectOptions(screen.getByLabelText("Supervisor"), "1");
    await user.click(screen.getByRole("button", { name: "Asignar CLÍNICA NORTE" }));
    expect(api.post).toHaveBeenCalledWith("/admin/assignments", { EmpleadoID: 1, ServicioID: 36 });
    expect(await screen.findByRole("button", { name: "Quitar CLÍNICA NORTE" })).toBeInTheDocument();
  });

  it("si lo tomó otro, muestra el motivo y refresca", async () => {
    const user = await abrir();
    api.post.mockRejectedValue({ response: { data: { error: "El servicio ya está asignado a otro supervisor" } } });
    await user.selectOptions(screen.getByLabelText("Supervisor"), "1");
    await user.click(screen.getByRole("button", { name: "Asignar CLÍNICA NORTE" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("ya está asignado a otro supervisor");
    expect(api.get.mock.calls.filter(([u]) => u === "/admin/assignments").length).toBe(2);
  });

  it("no quita nada si se cancela la confirmación", async () => {
    const user = await abrir();
    vi.spyOn(window, "confirm").mockReturnValue(false);
    await user.selectOptions(screen.getByLabelText("Supervisor"), "2");
    await user.click(screen.getByRole("button", { name: "Quitar ESCUELA SUR" }));
    expect(api.delete).not.toHaveBeenCalled();
  });
});
