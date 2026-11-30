import { describe, it, expect, vi, afterEach } from "vitest";
import { api } from "../../client/src/api/client";

describe("doble toque: un envío idéntico en camino no se manda dos veces", () => {
  afterEach(() => vi.restoreAllMocks());

  it("dos 'Crear OP' iguales a la vez = un solo pedido al servidor; después sí se puede repetir", async () => {
    let resolve!: (r: Response) => void;
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(
      () => new Promise<Response>((r) => (resolve = r))
    );
    const data = { productId: 1, quantityPlanned: 40 } as any;
    const a = api.createProductionOrder(data);
    const b = api.createProductionOrder(data);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    resolve(new Response(JSON.stringify({ id: 9 }), { status: 201, headers: { "Content-Type": "application/json" } }));
    expect(await a).toEqual({ id: 9 });
    expect(await b).toEqual({ id: 9 });

    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ id: 10 }), { status: 201 }));
    expect(await api.createProductionOrder(data)).toEqual({ id: 10 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("envíos distintos o lecturas no se juntan", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("[]", { status: 200 }));
    await Promise.all([api.getProducts(), api.getProducts()]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    fetchMock.mockClear();
    await Promise.all([
      api.createProductionOrder({ productId: 1, quantityPlanned: 40 } as any),
      api.createProductionOrder({ productId: 1, quantityPlanned: 41 } as any),
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
