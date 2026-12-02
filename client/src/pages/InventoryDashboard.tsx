import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Link } from "react-router-dom";
import { TriangleAlert, Warehouse } from "lucide-react";
import { api, type WarehouseStockSummary } from "../api/client";
import AsyncState from "../components/AsyncState";
import { SkeletonRows } from "../components/Skeleton";
import { nameWithMeasure } from "../lib/productMeasure";
import RollosClientes from "./RollosClientes";
import RollosExtrusion from "./RollosExtrusion";

const CATEGORIES = [
  { value: "", label: "Todos" },
  { value: "bultos", label: "Bultos" },
  { value: "rollos_prec_lam", label: "Rollo Precortado" },
  { value: "rollos_fuelle", label: "Rollos Fuelle" },
  { value: "mangueta", label: "Mangueta" },
  { value: "tiras", label: "Tiras" },
  { value: "control_impresion", label: "Control Impresión" },
  { value: "tubular", label: "Tubular" },
  { value: "semitubular", label: "Semi tubular" },
  { value: "laminado", label: "Laminado" },
];

/** Bodegas de planta con pestaña propia (pedido del cliente 2026-12-02: el
 * inventario separado por bodega). La principal es la primera pestaña. */
const STATION_TABS = ["extrusion", "impresion", "sellado", "precorte", "embobinado"] as const;
type View = "principal" | (typeof STATION_TABS)[number] | "extrusionRolls" | "clientes";

const fmtKg = (n: number) => n.toLocaleString("es-CO", { maximumFractionDigits: 2 });

/** Lo que hay físicamente en una bodega, por producto (rollos/bultos y kilos). */
function WarehouseProducts({ warehouse, emptyText }: { warehouse: WarehouseStockSummary | undefined; emptyText: string }) {
  if (!warehouse || warehouse.products.length === 0) {
    return <p className="bg-white dark:bg-slate-900 rounded-lg shadow p-4 text-sm text-slate-500 dark:text-slate-400">{emptyText}</p>;
  }
  return (
    <div className="bg-white dark:bg-slate-900 rounded-lg shadow overflow-x-auto">
      <table className="w-full text-sm">
        <thead className="bg-slate-100 dark:bg-slate-800 text-left">
          <tr>
            <th className="p-3">Producto</th>
            <th className="p-3">SKU</th>
            <th className="p-3 text-right">Rollos / bultos</th>
            <th className="p-3 text-right">Kilos</th>
            <th className="p-3">Para</th>
          </tr>
        </thead>
        <tbody>
          {warehouse.products.map((p) => (
            <tr key={p.productId} className="border-t">
              <td className="p-3">{nameWithMeasure(p)}</td>
              <td className="p-3 text-slate-500 dark:text-slate-400">{p.sku}</td>
              <td className="p-3 text-right">
                {p.rollCount}
                {p.finishedCount > 0 && p.finishedCount < p.rollCount && (
                  <span className="block text-xs text-slate-500">{p.finishedCount} terminados</span>
                )}
              </td>
              <td className="p-3 text-right font-medium">{fmtKg(p.kg)} kg</td>
              <td className="p-3 text-xs">{p.clients.length ? p.clients.join(", ") : <span className="text-slate-400">Stock general</span>}</td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr className="border-t bg-slate-50 dark:bg-slate-800 font-medium">
            <td className="p-3" colSpan={2}>
              Total
            </td>
            <td className="p-3 text-right">{warehouse.rollCount}</td>
            <td className="p-3 text-right">{fmtKg(warehouse.totalKg)} kg</td>
            <td />
          </tr>
        </tfoot>
      </table>
    </div>
  );
}

export default function InventoryDashboard() {
  const [category, setCategory] = useState("");
  const [view, setView] = useState<View>("principal");
  // "Ver solo esos" del aviso de stock mínimo.
  const [onlyBelowMin, setOnlyBelowMin] = useState(false);

  const stockQuery = useQuery({
    queryKey: ["inventory", category],
    queryFn: () => api.getInventory(category || undefined),
  });
  // Las alertas son un aviso secundario (banda amarilla arriba) — si fallan,
  // no tiene sentido bloquear toda la pantalla de existencias por eso.
  const { data: alerts } = useQuery({ queryKey: ["alerts"], queryFn: api.getAlerts });
  const byWarehouse = useQuery({ queryKey: ["inventoryByWarehouse"], queryFn: api.getInventoryByWarehouse });
  const { data: reservations } = useQuery({ queryKey: ["clientReservations"], queryFn: api.getClientReservations });
  // Rollos de Extrusión con material, en todas las bodegas, general y por cliente (pedido 2026-10-21).
  const { data: extrusionRolls } = useQuery({ queryKey: ["extrusionRolls"], queryFn: api.getExtrusionRolls });
  const extrusionCount = (extrusionRolls ?? []).reduce((acc, p) => acc + p.rollCount, 0);
  const clientCount = new Set((reservations ?? []).map((r) => r.client.id)).size;
  const warehouse = (station: string) => byWarehouse.data?.warehouses.find((w) => w.station === station);

  const tabClass = (active: boolean) =>
    `inline-flex items-center gap-2 px-4 py-2.5 text-sm sm:text-base font-semibold rounded-t-lg border-b-4 -mb-px whitespace-nowrap ${
      active
        ? "border-slate-800 dark:border-slate-200 text-slate-900 dark:text-slate-100 bg-white dark:bg-slate-900"
        : "border-transparent text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800"
    }`;
  const countBadge = (n: number, active: boolean) => (
    <span
      className={`text-xs rounded-full px-2 py-0.5 ${
        active ? "bg-slate-800 text-white dark:bg-slate-200 dark:text-slate-900" : "bg-slate-200 text-slate-700 dark:bg-slate-700 dark:text-slate-200"
      }`}
    >
      {n}
    </span>
  );
  const tab = (key: View, label: string, count?: number) => (
    <button key={key} type="button" role="tab" aria-selected={view === key} className={tabClass(view === key)} onClick={() => setView(key)}>
      {label} {count !== undefined && countBadge(count, view === key)}
    </button>
  );

  const stationLabel = (s: string) => warehouse(s)?.label ?? s;
  const stationView = STATION_TABS.find((s) => s === view);

  return (
    <div className="space-y-4">
      <div role="tablist" className="flex gap-1 border-b-2 border-slate-200 dark:border-slate-700 overflow-x-auto">
        {tab("principal", "Bodega principal")}
        {STATION_TABS.map((s) => tab(s, `Bodega ${stationLabel(s)}`, warehouse(s)?.rollCount))}
        {tab("extrusionRolls", "Rollos de Extrusión", extrusionRolls ? extrusionCount : undefined)}
        {tab("clientes", "Por cliente", reservations ? clientCount : undefined)}
      </div>

      {view === "clientes" ? (
        <RollosClientes embedded />
      ) : view === "extrusionRolls" ? (
        <RollosExtrusion />
      ) : stationView ? (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-sm text-slate-600 dark:text-slate-300 flex items-center gap-1.5">
              <Warehouse size={15} aria-hidden="true" />
              Lo que hay físicamente en la bodega de {stationLabel(stationView)}, por producto (saldo de cada rollo o bulto).
              {(warehouse(stationView)?.inTransitCount ?? 0) > 0 && ` Además hay ${warehouse(stationView)!.inTransitCount} en camino.`}
            </p>
            <Link to="/produccion/inventario-bodegas" className="text-sm text-sky-700 dark:text-sky-400 hover:underline">
              Ver rollo por rollo →
            </Link>
          </div>
          <AsyncState query={byWarehouse} skeleton={<SkeletonRows rows={4} cols={5} />} errorMessage="No se pudo cargar el inventario de la bodega.">
            {() => (
              <WarehouseProducts warehouse={warehouse(stationView)} emptyText={`No hay rollos ni bultos con saldo en la bodega de ${stationLabel(stationView)}.`} />
            )}
          </AsyncState>
        </div>
      ) : (
        <>
          <div className="hidden md:flex gap-2 overflow-x-auto">
            {CATEGORIES.map((c) => (
              <button
                key={c.value}
                onClick={() => setCategory(c.value)}
                className={`px-3 py-1.5 rounded-full text-sm whitespace-nowrap border ${
                  category === c.value ? "bg-slate-800 text-white border-slate-800" : "bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200"
                }`}
              >
                {c.label}
              </button>
            ))}
          </div>

          {/* En celular, un select nativo en vez de la fila de píldoras. */}
          <select
            className="md:hidden w-full border rounded-lg px-3 py-2.5 text-sm bg-white dark:bg-slate-900 dark:border-slate-700 dark:text-slate-100"
            value={category}
            onChange={(e) => setCategory(e.target.value)}
          >
            {CATEGORIES.map((c) => (
              <option key={c.value} value={c.value}>
                {c.label}
              </option>
            ))}
          </select>

          {/* Aviso corto (antes listaba los 297 nombres en un párrafo): el
              detalle se ve filtrando la tabla. */}
          {alerts && alerts.length > 0 && (
            <div className="bg-amber-50 dark:bg-amber-950 border border-amber-300 dark:border-amber-800 text-amber-800 dark:text-amber-300 rounded px-4 py-2 text-sm flex flex-wrap items-center gap-2">
              <TriangleAlert size={16} strokeWidth={2} className="flex-shrink-0" />
              <span>
                {alerts.length === 1 ? "1 producto está" : `${alerts.length} productos están`} por debajo de su stock mínimo.
              </span>
              <button type="button" onClick={() => setOnlyBelowMin((v) => !v)} className="font-medium underline">
                {onlyBelowMin ? "Ver todos" : "Ver solo esos"}
              </button>
            </div>
          )}

          <AsyncState
            query={stockQuery}
            skeleton={<SkeletonRows rows={6} cols={6} />}
            emptyMessage="No hay productos en esta categoría."
            errorMessage="No se pudieron cargar las existencias."
          >
            {(allStock) => {
              const stock = onlyBelowMin ? allStock.filter((p: any) => p.belowMinimum) : allStock;
              return (
                <>
                  <p className="text-sm text-slate-600 dark:text-slate-300">
                    Producto terminado en la bodega principal (entra al aprobar Calidad o por ajuste de inventario).
                  </p>
                  <div className="hidden md:block bg-white dark:bg-slate-900 rounded-lg shadow overflow-x-auto">
                    <table className="w-full text-sm">
                      <thead className="bg-slate-100 dark:bg-slate-800 text-left">
                        <tr>
                          <th className="p-3">SKU</th>
                          <th className="p-3">Producto</th>
                          <th className="p-3">Stock actual</th>
                          <th className="p-3" title="Fabricado para un cliente y todavía no despachado: no se puede vender a otro">
                            Para clientes
                          </th>
                          <th className="p-3" title="Lo que se puede despachar a cualquier cliente">
                            Stock general
                          </th>
                          <th className="p-3">Mínimo</th>
                          <th className="p-3">Estado</th>
                        </tr>
                      </thead>
                      <tbody>
                        {stock.map((p: any) => (
                          <tr key={p.id} className="border-t">
                            <td className="p-3">{p.sku}</td>
                            <td className="p-3">{nameWithMeasure(p)}</td>
                            <td className="p-3">
                              {p.currentStock} {p.unit}
                            </td>
                            <td className="p-3">
                              {p.reservedStock > 0 ? (
                                <button type="button" onClick={() => setView("clientes")} className="text-sky-700 dark:text-sky-400 hover:underline">
                                  {p.reservedStock} {p.unit}
                                </button>
                              ) : (
                                <span className="text-slate-400">—</span>
                              )}
                            </td>
                            <td className={`p-3 font-medium ${p.availableStock < 0 ? "text-red-600 dark:text-red-400" : ""}`}>
                              {p.availableStock} {p.unit}
                            </td>
                            <td className="p-3">{p.minStock}</td>
                            <td className="p-3">
                              {p.belowMinimum ? (
                                <span className="text-amber-700 dark:text-amber-400 font-medium">Bajo mínimo</span>
                              ) : (
                                <span className="text-emerald-700 dark:text-emerald-400">OK</span>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>

                  <div className="md:hidden bg-white dark:bg-slate-900 rounded-lg shadow divide-y divide-slate-100 dark:divide-slate-700">
                    {stock.map((p: any) => (
                      <div key={p.id} className="p-4 space-y-1">
                        <div className="flex items-center justify-between gap-2">
                          <p className="font-medium text-slate-800 dark:text-slate-100">
                            {nameWithMeasure(p)} <span className="text-slate-400 dark:text-slate-400 font-normal">({p.sku})</span>
                          </p>
                          {p.belowMinimum ? (
                            <span className="text-amber-700 dark:text-amber-400 font-medium text-xs shrink-0">Bajo mínimo</span>
                          ) : (
                            <span className="text-emerald-700 dark:text-emerald-400 text-xs shrink-0">OK</span>
                          )}
                        </div>
                        <p className="text-sm text-slate-500 dark:text-slate-400">
                          Stock: {p.currentStock} {p.unit} · Mínimo: {p.minStock}
                        </p>
                        {p.reservedStock > 0 && (
                          <p className="text-sm text-slate-500 dark:text-slate-400">
                            <button type="button" onClick={() => setView("clientes")} className="text-sky-700 dark:text-sky-400 hover:underline">
                              Para clientes: {p.reservedStock} {p.unit}
                            </button>{" "}
                            · Stock general:{" "}
                            <span className={`font-medium ${p.availableStock < 0 ? "text-red-600 dark:text-red-400" : "text-slate-700 dark:text-slate-200"}`}>
                              {p.availableStock} {p.unit}
                            </span>
                          </p>
                        )}
                      </div>
                    ))}
                  </div>
                </>
              );
            }}
          </AsyncState>

          {/* Rollos y bultos que están físicamente en la principal (devueltos
              de las estaciones, esperando despacho al cliente). */}
          {(warehouse("principal")?.products.length ?? 0) > 0 && (
            <div className="space-y-2">
              <p className="text-sm font-medium text-slate-700 dark:text-slate-200">Rollos y bultos en la bodega principal</p>
              <WarehouseProducts warehouse={warehouse("principal")} emptyText="" />
            </div>
          )}
        </>
      )}
    </div>
  );
}
