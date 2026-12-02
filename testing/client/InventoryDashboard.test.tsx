import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import InventoryDashboard from "../../client/src/pages/InventoryDashboard";

vi.mock("../../client/src/api/client", () => ({
  api: {
    getInventory: vi.fn(),
    getAlerts: vi.fn(),
    getInventoryByWarehouse: vi.fn(),
    getClientReservations: vi.fn().mockResolvedValue([]),
    getExtrusionRolls: vi.fn().mockResolvedValue([]),
  },
}));
vi.mock("../../client/src/pages/RollosClientes", () => ({ default: () => <p>por cliente</p> }));
import { api } from "../../client/src/api/client";

const prod = (id: number, name: string, below: boolean) => ({
  id, sku: `P-${id}`, name, measure: "55x70", measureUnit: "Cms.", calibre: null, color: null, unit: "kg",
  minStock: 50, currentStock: below ? 0 : 80, reservedStock: 0, availableStock: below ? 0 : 80, belowMinimum: below,
});
const wh = (station: string, label: string, products: any[] = []) => ({
  station, label, rollCount: products.reduce((a, p) => a + p.rollCount, 0), totalKg: products.reduce((a, p) => a + p.kg, 0), inTransitCount: 0, products,
});

function renderPage() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <InventoryDashboard />
      </MemoryRouter>
    </QueryClientProvider>
  );
}

describe("Existencias", () => {
  beforeEach(() => {
    vi.mocked(api.getInventory).mockResolvedValue([prod(1, "Bolsa basura", true), prod(2, "Bolsa camiseta", false)] as any);
    vi.mocked(api.getAlerts).mockResolvedValue([prod(1, "Bolsa basura", true)] as any);
    vi.mocked(api.getInventoryByWarehouse).mockResolvedValue({
      warehouses: [
        wh("extrusion", "Extrusión"),
        wh("impresion", "Impresión"),
        wh("sellado", "Sellado", [
          { productId: 7, sku: "TUB-24", name: "Tubular", measure: "24", measureUnit: "Pulgadas", calibre: "07", color: null, rollCount: 3, finishedCount: 0, kg: 150.5, clients: ["TECSOPACK"] },
        ]),
        wh("precorte", "Precorte"),
        wh("embobinado", "Embobinado"),
        wh("principal", "Bodega principal"),
      ],
    } as any);
  });

  it("el aviso de stock mínimo es corto (no lista todos los nombres) y 'Ver solo esos' filtra la tabla", async () => {
    renderPage();
    expect(await screen.findByText(/1 producto está por debajo de su stock mínimo/)).toBeInTheDocument();
    expect(screen.queryByText(/bajo stock mínimo: Bolsa basura/)).not.toBeInTheDocument();
    expect(await screen.findAllByText(/Bolsa camiseta/)).not.toHaveLength(0);
    await userEvent.setup().click(screen.getByRole("button", { name: "Ver solo esos" }));
    expect(screen.queryAllByText(/Bolsa camiseta/)).toHaveLength(0);
    expect(screen.getAllByText(/Bolsa basura/).length).toBeGreaterThan(0);
  });

  it("cada bodega tiene su pestaña con lo que hay ahí, por producto", async () => {
    renderPage();
    const user = userEvent.setup();
    const tab = await screen.findByRole("tab", { name: /Bodega Sellado/ });
    expect(tab).toHaveTextContent("3");
    await user.click(tab);
    const table = await screen.findByRole("table");
    expect(within(table).getByText("Tubular · 24 pulg · cal 07")).toBeInTheDocument();
    expect(within(table).getAllByText("150,5 kg").length).toBeGreaterThan(0);
    expect(within(table).getByText("TECSOPACK")).toBeInTheDocument();
    await user.click(screen.getByRole("tab", { name: /Bodega Precorte/ }));
    expect(await screen.findByText(/No hay rollos ni bultos con saldo en la bodega de Precorte/)).toBeInTheDocument();
  });
});
