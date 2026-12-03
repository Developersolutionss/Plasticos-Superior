-- N° de la orden de extrusión (de la planilla del cliente) en los ingresos de
-- inventario inicial. Solo agrega una columna opcional: no toca datos.
ALTER TABLE "production_orders" ADD COLUMN IF NOT EXISTS "extrusion_order_ref" TEXT;
