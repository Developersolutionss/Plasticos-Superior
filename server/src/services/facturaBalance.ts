/**
 * Total, pagado y saldo de una factura, en centavos exactos (revisión
 * 2026-11-30). Antes cada módulo sumaba con decimales a su manera: una
 * factura pagada completa podía quedar "pago parcial" por una fracción de
 * centavo, y la ficha del cliente, el dashboard y el Excel no coincidían.
 * Todos usan esta función.
 */
export interface FacturaLike {
  items: { quantity: unknown; unitPrice: unknown }[];
  payments: { amount: unknown }[];
}

export function facturaBalance(f: FacturaLike) {
  const totalC = Math.round(f.items.reduce((sum, it) => sum + Number(it.quantity) * Number(it.unitPrice), 0) * 100);
  const paidC = f.payments.reduce((sum, p) => sum + Math.round(Number(p.amount) * 100), 0);
  const saldoC = totalC - paidC;
  return {
    total: totalC / 100,
    paid: paidC / 100,
    saldo: saldoC / 100,
    /** Le falta al menos un centavo por pagar. */
    pendiente: saldoC > 0,
  };
}

/** Estado según lo pagado: emitida (nada), pagada_parcial o pagada. */
export function facturaStatusFor(f: FacturaLike): "emitida" | "pagada_parcial" | "pagada" {
  const b = facturaBalance(f);
  if (b.paid <= 0) return "emitida";
  return b.pendiente ? "pagada_parcial" : "pagada";
}
