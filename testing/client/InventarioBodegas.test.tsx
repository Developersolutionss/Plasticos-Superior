import { describe, it, expect, vi, beforeEach } from "vitest";
import { useState } from "react";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import InventarioBodegas from "../../client/src/pages/InventarioBodegas";
import { AuthProvider } from "../../client/src/auth/AuthContext";

vi.mock("../../client/src/api/client", async () => {
  const actual = await vi.importActual<typeof import("../../client/src/api/client")>("../../client/src/api/client");
  return {
    ApiError: actual.ApiError,
    api: { getWarehouseInventory: vi.fn(), countRoll: vi.fn(), getProducts: vi.fn(), getClients: vi.fn(), createOpeningStock: vi.fn(), getOpeningStockOrders: vi.fn(), getPrinters: vi.fn(), printRollLabelsOn: vi.fn(), getPrintJobs: vi.fn() },
  };
});

// El escáner real usa la cámara (no hay en jsdom): mismo reemplazo por
// "código a mano" que en OrdenProduccionDetalle.test.tsx.
vi.mock("../../client/src/components/BarcodeScanner", () => ({
  default: ({ onDetected }: { onDetected: (code: string) => void }) => {
    const [value, setValue] = useState("");
    return (
      <div>
        <input placeholder="código escaneado" value={value} onChange={(e) => setValue(e.target.value)} />
        <button type="button" onClick={() => onDetected(value)}>
          Usar código
        </button>
      </div>
    );
  },
}));

import { api, ApiError } from "../../client/src/api/client";

const op = { id: 3, orderNumber: "OP-00003", product: { name: "Bolsa 20x30", sku: "SKU1" } };
const roll = (over: Record<string, unknown>) => ({
  rollId: 1,
  code: "EXT-1",
  label: null,
  weightKg: 60,
  remainingKg: 60,
  productionOrder: op,
  lastCount: null,
  since: "2026-09-20T10:00:00Z",
  days: 0,
  stale: false,
  pendingTo: [],
  ...over,
});

const INVENTORY = {
  staleDays: 7,
  staleTransitHours: 24,
  warehouses: [
    {
      station: "extrusion",
      label: "Extrusión",
      rollCount: 1,
      totalKg: 60,
      staleCount: 0,
      inTransitCount: 0,
      staleTransitCount: 0,
      inTransitKg: 0,
      items: [roll({ pendingTo: ["sellado"] })],
    },
    { station: "impresion", label: "Impresión", rollCount: 0, totalKg: 0, staleCount: 0, inTransitCount: 0, staleTransitCount: 0, inTransitKg: 0, items: [] },
    {
      station: "sellado",
      label: "Sellado",
      rollCount: 1,
      totalKg: 35,
      staleCount: 1,
      inTransitCount: 0,
      staleTransitCount: 0,
      inTransitKg: 0,
      items: [roll({ rollId: 2, code: "EXT-2", weightKg: 60, remainingKg: 35, days: 10, stale: true })],
    },
    { station: "precorte", label: "Precorte", rollCount: 0, totalKg: 0, staleCount: 0, inTransitCount: 1, staleTransitCount: 1, inTransitKg: 80, items: [] },
  ],
  inTransit: [
    {
      ...roll({ rollId: 3, code: "EXT-3", weightKg: 80, remainingKg: 80 }),
      transferId: 9,
      fromStation: "extrusion",
      toStation: "precorte",
      carrierName: "Juan Camionero",
      hours: 30,
      stale: true,
      dispatchedKg: 80,
    },
  ],
};

function renderPage(role: string) {
  localStorage.setItem("token", "t");
  localStorage.setItem("user", JSON.stringify({ id: 1, name: "Usuario", role, email: "u@empresa.com" }));
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <AuthProvider>
        <MemoryRouter>
          <InventarioBodegas />
        </MemoryRouter>
      </AuthProvider>
    </QueryClientProvider>
  );
}

describe("InventarioBodegas", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.getWarehouseInventory).mockResolvedValue(INVENTORY as any);
    vi.mocked(api.getProducts).mockResolvedValue([
      { id: 7, sku: "TUB-24", name: "Tubular", measure: "24", measureUnit: "Pulgadas", calibre: "07", color: null },
      { id: 8, sku: "BOL-10", name: "Bolsa", measure: "10x15", measureUnit: "Pulgadas", calibre: "2", color: null },
    ] as any);
    vi.mocked(api.getClients).mockResolvedValue([{ id: 4, name: "KLISTO" }] as any);
    vi.mocked(api.getPrinters).mockResolvedValue([]);
    vi.mocked(api.getOpeningStockOrders).mockResolvedValue([]);
  });

  it("muestra cada bodega con su total, los rollos parados y lo que está en camino", async () => {
    renderPage("almacen_despachos");
    expect(await screen.findByText("Bodega de Sellado")).toBeInTheDocument();
    expect(screen.getByText("1 parado más de 7 días")).toBeInTheDocument();
    expect(screen.getByText(/Está acá hace 10 días \(más de 7 días sin usarse\)/)).toBeInTheDocument();
    expect(screen.getByText("de 60 kg")).toBeInTheDocument(); // EXT-2: saldo 35 de 60
    expect(screen.getByText(/lo lleva Juan Camionero/)).toBeInTheDocument();
    expect(screen.getByText(/1 en camino \(80 kg\)/)).toBeInTheDocument();
    // Un operario no ajusta por conteo.
    expect(screen.queryByText("Ajustar por conteo")).not.toBeInTheDocument();
  });

  it("un operario abre directo en la bodega de su estación y puede volver a ver todas", async () => {
    renderPage("operario_sellado");
    await screen.findByText("Bodega de Sellado");
    expect(screen.queryByText("Bodega de Extrusión")).not.toBeInTheDocument();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /Sellado.*35 kg/ }));
    expect(screen.getByText("Bodega de Extrusión")).toBeInTheDocument();
  });

  it("tocar una bodega filtra la lista a esa bodega", async () => {
    renderPage("almacen_despachos");
    await screen.findByText("Bodega de Sellado");
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /Sellado.*35 kg/ }));
    expect(screen.getByText("Bodega de Sellado")).toBeInTheDocument();
    expect(screen.queryByText("Bodega de Extrusión")).not.toBeInTheDocument();
    expect(screen.queryByText(/lo lleva Juan Camionero/)).not.toBeInTheDocument(); // va a Precorte
  });

  it("Gestión ajusta un rollo por conteo y ve el resultado; si el servidor rechaza, ve el motivo", async () => {
    renderPage("gerente_produccion");
    await screen.findByText("Bodega de Sellado");
    const user = userEvent.setup();
    const fila = screen.getByText("EXT-2").closest("li") as HTMLElement;

    vi.mocked(api.countRoll).mockResolvedValueOnce({ rollId: 2, code: "EXT-2", previousKg: 35, newKg: 33.5, deltaKg: -1.5 });
    await user.click(within(fila).getByText("Ajustar por conteo"));
    const peso = within(fila).getByLabelText("Peso contado de EXT-2");
    expect(within(fila).getByLabelText("Motivo del ajuste de EXT-2")).toHaveValue("Pesaje de inventario");
    await user.clear(peso);
    await user.type(peso, "33.5");
    await user.click(within(fila).getByRole("button", { name: "Guardar conteo" }));
    expect(api.countRoll).toHaveBeenCalledWith(2, { countedKg: 33.5, notes: "Pesaje de inventario" });
    expect(await within(fila).findByText("EXT-2: saldo 35 → 33.5 kg (-1.5 kg)")).toBeInTheDocument();

    vi.mocked(api.countRoll).mockRejectedValueOnce(new ApiError("El rollo EXT-2 está en camino a Precorte — primero hay que recibirlo", 400));
    await user.click(within(fila).getByText("Ajustar por conteo"));
    await user.clear(within(fila).getByLabelText("Motivo del ajuste de EXT-2"));
    await user.type(within(fila).getByLabelText("Motivo del ajuste de EXT-2"), "Re-pesaje");
    await user.click(within(fila).getByRole("button", { name: "Guardar conteo" }));
    expect(await within(fila).findByText(/está en camino a Precorte/)).toBeInTheDocument();
  });

  it("marca a dónde está pendiente de despacharse un rollo y lo que lleva demasiado en camino", async () => {
    renderPage("almacen_despachos");
    await screen.findByText("Bodega de Sellado");
    expect(screen.getByText("Pendiente de despachar a Sellado")).toBeInTheDocument();
    expect(screen.getByText("1 sin recibir hace más de 24 h")).toBeInTheDocument();
    expect(screen.getByText(/nadie confirmó que llegó/)).toBeInTheDocument();
  });

  it("escanear un rollo lo ubica: filtra a su bodega, y a Gestión le abre el conteo ya listo", async () => {
    renderPage("gerente_produccion");
    await screen.findByText("Bodega de Sellado");
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /Escanear rollo/ }));
    // Con token y todo, como sale del QR: solo se usa el código.
    await user.type(screen.getByPlaceholderText("código escaneado"), "ext-2-K7M9XT4P2R6HW3JC");
    await user.click(screen.getByRole("button", { name: "Usar código" }));

    expect(await screen.findByText("EXT-2 está en la bodega de Sellado")).toBeInTheDocument();
    expect(screen.queryByText("Bodega de Extrusión")).not.toBeInTheDocument();
    const fila = screen.getByText("EXT-2").closest("li") as HTMLElement;
    expect(within(fila).getByLabelText("Peso contado de EXT-2")).toHaveValue(35);
    expect(within(fila).getByLabelText("Peso contado de EXT-2")).toHaveFocus();
  });

  it("escanear: uno en camino dice a dónde va; uno que no está en ninguna bodega lo avisa", async () => {
    renderPage("operario_sellado");
    await screen.findByText("Bodega de Sellado");
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /Escanear rollo/ }));
    await user.type(screen.getByPlaceholderText("código escaneado"), "EXT-3");
    await user.click(screen.getByRole("button", { name: "Usar código" }));
    expect(await screen.findByText(/EXT-3 está en camino a la bodega de Precorte \(lo lleva Juan Camionero\)/)).toBeInTheDocument();
    expect(screen.getByText("Bodega de Precorte")).toBeInTheDocument();
    // Un operario no cuenta: no se abre nada.
    expect(screen.queryByLabelText(/Peso contado/)).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /Escanear rollo/ }));
    await user.type(screen.getByPlaceholderText("código escaneado"), "EXT-99");
    await user.click(screen.getByRole("button", { name: "Usar código" }));
    expect(await screen.findByText(/EXT-99 no está en ninguna bodega con saldo/)).toBeInTheDocument();
  });

  it("la bodega principal aparece con lo terminado que ya volvió; lo terminado que sigue en su estación dice que falta devolverlo, y no se cuenta", async () => {
    const terminado = (over: Record<string, unknown>) => roll({ finished: true, pendingReturn: false, weightKg: 18, remainingKg: 18, ...over });
    vi.mocked(api.getWarehouseInventory).mockResolvedValue({
      ...INVENTORY,
      warehouses: [
        ...INVENTORY.warehouses.map((w) =>
          w.station === "precorte"
            ? { ...w, rollCount: 1, totalKg: 18, pendingReturnCount: 1, items: [terminado({ rollId: 20, code: "PRE-7", pendingReturn: true })] }
            : { ...w, pendingReturnCount: 0 }
        ),
        {
          station: "principal",
          label: "Bodega principal",
          rollCount: 1,
          totalKg: 18,
          staleCount: 0,
          pendingReturnCount: 0,
          inTransitCount: 0,
          staleTransitCount: 0,
          inTransitKg: 0,
          items: [terminado({ rollId: 21, code: "SELL-4" })],
        },
      ],
    } as any);
    renderPage("gerente_produccion");
    expect((await screen.findAllByText("Bodega principal")).length).toBeGreaterThan(0);
    expect(screen.getByText("1 por devolver a la principal")).toBeInTheDocument();

    const falta = screen.getByText("PRE-7").closest("li") as HTMLElement;
    expect(within(falta).getByText("Falta devolverlo a la bodega principal")).toBeInTheDocument();
    expect(within(falta).getByText("producto terminado")).toBeInTheDocument();
    expect(within(falta).queryByText("Ajustar por conteo")).not.toBeInTheDocument();

    const enPrincipal = screen.getByText("SELL-4").closest("li") as HTMLElement;
    expect(within(enPrincipal).queryByText("Falta devolverlo a la bodega principal")).not.toBeInTheDocument();
    // Tocar la tarjeta filtra a la principal.
    await userEvent.setup().click(screen.getByRole("button", { name: /Bodega principal.*18 kg/ }));
    expect(screen.queryByText("PRE-7")).not.toBeInTheDocument();
    expect(screen.getByText("SELL-4")).toBeInTheDocument();
  });
  it("ingreso de inventario inicial: solo Gestión ve el botón", async () => {
    renderPage("almacen_despachos");
    await screen.findByText("Bodega de Sellado");
    expect(screen.queryByRole("button", { name: /Ingresar rollos que ya están en bodega/ })).not.toBeInTheDocument();
  });

  it("ingreso de inventario inicial: rollos con peso y tiquete, sin QR, a la bodega de Sellado; después imprime las etiquetas", async () => {
    vi.mocked(api.createOpeningStock).mockResolvedValue({
      order: { id: 55, orderNumber: "OP-00055" },
      productName: "Tubular",
      warehouse: "sellado",
      totalKg: 99.5,
      rolls: [
        { id: 1, code: "EXT-40", ticket: "T-1", weightKg: 48.5, possessionToken: "A", qrDataUrl: "data:image/png;base64,AAA" },
        { id: 2, code: "EXT-41", ticket: "T-2", weightKg: 51, possessionToken: "B", qrDataUrl: "data:image/png;base64,BBB" },
      ],
    });
    const win = { document: { write: vi.fn(), close: vi.fn() }, focus: vi.fn(), print: vi.fn(), onload: null };
    const open = vi.spyOn(window, "open").mockReturnValue(win as any);
    renderPage("gerente_produccion");
    await screen.findByText("Bodega de Sellado");
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /Ingresar rollos que ya están en bodega/ }));

    // Sin peso no deja guardar.
    await user.click(screen.getByRole("button", { name: /^Ingresar/ }));
    expect(screen.getByText("Elegí el producto final de estos rollos")).toBeInTheDocument();

    await user.type(screen.getByRole("searchbox", { name: "Buscar producto" }), "24 07");
    const productSelect = screen.getByRole("combobox", { name: "Producto" });
    expect(within(productSelect).queryByText(/Bolsa/)).not.toBeInTheDocument();
    await user.selectOptions(productSelect, "7");

    // Enter en la última fila agrega otra: los tiquetes se cargan seguidos.
    await user.type(screen.getByRole("spinbutton", { name: "Peso del rollo 1 (kg)" }), "48.5");
    await user.type(screen.getByRole("textbox", { name: "Tiquete del rollo 1" }), "T-1{Enter}");
    await user.type(screen.getByRole("spinbutton", { name: "Peso del rollo 2 (kg)" }), "51");
    await user.type(screen.getByRole("textbox", { name: "Tiquete del rollo 2" }), "T-2");
    expect(screen.getByText("99.5 kg")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Ingresar 2 rollos" }));

    expect(api.createOpeningStock).toHaveBeenCalledWith({
      productId: 7,
      clientId: undefined,
      warehouse: "sellado",
      rolls: [
        { weightKg: 48.5, ticket: "T-1" },
        { weightKg: 51, ticket: "T-2" },
      ],
      notes: undefined,
    });
    expect(await screen.findByText(/quedaron en/)).toHaveTextContent("2 rollos (99.5 kg) de Tubular quedaron en la bodega de Sellado como OP-00055");
    expect(screen.getByRole("link", { name: "Abrir OP-00055" })).toHaveAttribute("href", "/produccion/ordenes/55");

    await user.click(screen.getByRole("button", { name: "Imprimir etiquetas en este equipo (2)" }));
    expect(open).toHaveBeenCalled();
    const html = win.document.write.mock.calls[0][0] as string;
    expect(html).toContain("EXT-40");
    expect(html).toContain("EXT-41");
    expect(html).toContain("OBS: Tiquete T-2");
    expect(html).toContain("MATERIAL TUBULAR"); // etiqueta de rollo de Extrusión (tiquete "Material Tubular")
    expect(html).toContain("TUBULAR · REF 24 PULG");
    expect(html).toContain("<small>CALIBRE:</small><b>07</b>");
    expect(html).toContain("<small>ROLLO Nº:</small><b>2</b>");
    open.mockRestore();
  });
  it("ingreso de inventario inicial: si ya hay una OP de esa orden (mismo producto y cliente), los rollos se suman ahí", async () => {
    vi.mocked(api.getOpeningStockOrders).mockResolvedValue([{ id: 21, orderNumber: "OP-00003", createdAt: "2026-11-29", rollCount: 1, totalKg: 21.9 }]);
    vi.mocked(api.createOpeningStock).mockResolvedValue({
      order: { id: 21, orderNumber: "OP-00003" },
      appended: true,
      productName: "Tubular",
      warehouse: "impresion",
      totalKg: 29.4,
      rolls: [{ id: 2, code: "EXT-4", ticket: "46670", weightKg: 29.4, possessionToken: "B", qrDataUrl: "data:image/png;base64,BBB", rollNumber: 2 }],
    });
    renderPage("gerente_produccion");
    await screen.findByText("Bodega de Sellado");
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /Ingresar rollos que ya están en bodega/ }));
    await user.selectOptions(screen.getByRole("combobox", { name: "Producto" }), "7");
    // Ya elegida: sumar a la OP que existe.
    expect(await screen.findByRole("radio", { name: /Sumar a OP-00003 \(1 rollo · 21.9 kg\)/ })).toBeChecked();
    await user.type(screen.getByRole("spinbutton", { name: "Peso del rollo 1 (kg)" }), "29.4");
    await user.type(screen.getByRole("textbox", { name: "Tiquete del rollo 1" }), "46670");
    await user.click(screen.getByRole("button", { name: "Ingresar 1 rollo" }));
    expect(api.createOpeningStock).toHaveBeenCalledWith(expect.objectContaining({ orderId: 21, rolls: [{ weightKg: 29.4, ticket: "46670" }] }));
    expect(await screen.findByText(/se sumaron a/)).toHaveTextContent("y se sumaron a OP-00003");
  });

  it("ingreso de inventario inicial: se puede elegir crear una OP nueva aunque haya una abierta", async () => {
    vi.mocked(api.getOpeningStockOrders).mockResolvedValue([{ id: 21, orderNumber: "OP-00003", createdAt: "2026-11-29", rollCount: 1, totalKg: 21.9 }]);
    vi.mocked(api.createOpeningStock).mockResolvedValue({
      order: { id: 30, orderNumber: "OP-00010" }, appended: false, productName: "Tubular", warehouse: "sellado", totalKg: 10,
      rolls: [{ id: 3, code: "EXT-9", ticket: null, weightKg: 10, possessionToken: "C", qrDataUrl: "data:image/png;base64,CCC", rollNumber: 1 }],
    });
    renderPage("gerente_produccion");
    await screen.findByText("Bodega de Sellado");
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /Ingresar rollos que ya están en bodega/ }));
    await user.selectOptions(screen.getByRole("combobox", { name: "Producto" }), "7");
    await user.click(await screen.findByRole("radio", { name: /crear una OP nueva/ }));
    await user.type(screen.getByRole("spinbutton", { name: "Peso del rollo 1 (kg)" }), "10");
    await user.click(screen.getByRole("button", { name: "Ingresar 1 rollo" }));
    expect(api.createOpeningStock).toHaveBeenCalledWith(expect.objectContaining({ orderId: undefined }));
  });
  it("los rollos de una misma orden se ven juntos (OP y orden de extrusión) y se despliegan al tocarla", async () => {
    const op5 = { id: 5, orderNumber: "OP-00005", extrusionOrderRef: "4105", openingStock: true, product: { name: "Bolsa manigueta", sku: "BUL-003" }, client: { id: 1, name: "AGROPECUARIA LA SEVILLANA" } };
    const inv = structuredClone(INVENTORY) as any;
    inv.warehouses.find((w: any) => w.station === "impresion").items = [
      roll({ rollId: 11, code: "EXT-5", label: "44801", remainingKg: 33.5, productionOrder: op5 }),
      roll({ rollId: 12, code: "EXT-6", label: "44810", remainingKg: 36.4, productionOrder: op5 }),
      roll({ rollId: 13, code: "EXT-7", label: "44829", remainingKg: 39.2, productionOrder: op5 }),
    ];
    vi.mocked(api.getWarehouseInventory).mockResolvedValue(inv);
    renderPage("gerente_produccion");
    const user = userEvent.setup();
    await screen.findByText("Bodega de Sellado");
    const grupo = (await screen.findByText(/Orden de extrusión 4105/)).closest("button")!;
    expect(grupo).toHaveTextContent("OP-00005");
    expect(grupo).toHaveTextContent("109.1 kg");
    expect(grupo).toHaveTextContent("3 rollos");
    expect(screen.queryByText("EXT-6")).not.toBeInTheDocument();
    await user.click(grupo);
    expect(screen.getByText("EXT-6")).toBeInTheDocument();
    expect(screen.getByText("(44810)")).toBeInTheDocument();
  });
});
