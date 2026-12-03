# 05 — API

Base URL en desarrollo: `http://localhost:4000`. Los endpoints están bajo `/api/*`. El frontend los consume como `/api/*` a través del proxy de Vite. Ver [03 — Arquitectura](03-architecture.md).

## Autenticación

Todos los endpoints exigen el header:

```
Authorization: Bearer <token>
```

excepto:
- `POST /api/auth/login` (crea el token).
- `POST /api/auth/forgot-password` y `POST /api/auth/reset-password`.
- `GET /webhook/whatsapp` y `POST /webhook/whatsapp` (handshake de Meta).
- `GET /api/public/locations/:token` (consulta pública de una ubicación de bodega vía QR, sin login — ver sección Almacén/WMS).

Si el token falta o es inválido → `401 { "error": "..." }`.

### Obtener un token

```bash
curl -X POST http://localhost:4000/api/auth/login \
  -H "Content-Type: application/json" \
  -d '{"email":"admin@empresa.com","password":"password123"}'
```

Respuesta (sin 2FA):

```json
{
  "token": "<jwt>",
  "user": { "id": 1, "name": "Admin", "role": "super_admin", "email": "admin@empresa.com", "twoFactorEnabled": false }
}
```

### Permisos por rol

Además de `requireAuth`, varios routers aplican el rol **a nivel de router** (protegen también los `GET`). Reglas por módulo:

- **Clientes (CRM)** — `GET /clients` acepta también almacén y gestión de producción (para elegir cliente al armar una OP o un despacho); el resto del módulo (crear, editar, contactos, direcciones, interacciones, cartera, productos manuales) exige rol de ventas (`super_admin`, `admin`, `ventas_pedidos`).
- **Cotizaciones, Pedidos y Facturas** — todo el módulo: rol de ventas.
- **Despachos** — la lectura (`GET /`, `GET /summary-by-client`) admite también Ventas (`ROLES.DESPACHOS_LECTURA`), para que puedan confirmarle a un cliente si ya se despachó. Crear, marcar ítems y cancelar siguen siendo solo de rol de almacén (`super_admin`, `admin`, `almacen_despachos`).
- **Órdenes de producción** — todo el módulo: rol de OPERARIOS (`ROLES.OPERARIOS`, que incluye gestión de producción). Crear, derivar, editar el encabezado, Planeación y borrar rollo/adjunto exigen además gestión de producción (`gerente_produccion`, `planeacion`). Cerrar una OP (`POST /:id/close`) es del **operario de esa estación** (`ROLES.CIERRE_OP`), no de gestión — gestión no cierra OPs directamente. `PATCH /:id/material-para` es de cualquier operario, pero solo puede tocar OPs de su propia estación. Registrar un rollo: operarios o gestión (un operario solo en **su** estación, `OPERARIO_STATIONS`). Calidad y Auditoría entran al router solo para las lecturas que necesitan (cola de Calidad, Trazabilidad); Calidad además tiene su propio endpoint de mutación (`POST /:id/quality-check`).
- **Etiquetas de bulto** — todo el módulo: rol de OPERARIOS. Generar un lote (`POST /generate`) exige además gestión de producción.
- **Producción** (alta manual/Excel) — almacén o gestión de producción.
- **Inventario** — `GET /`, `GET /alerts` exigen `ROLES.EXISTENCIAS` (almacén, planeación, ventas — **no** `gerente_produccion`, a pedido del cliente); `GET /products` (el selector de producto que reutilizan Cotizaciones/Pedidos/Facturas/OP) exige `ROLES.INVENTARIO` (existencias + `gerente_produccion`); `GET /movements` exige rol de almacén.
- **Materia prima** — todo el módulo: `ROLES.INVENTARIO`.
- **Almacén / WMS** — todo el módulo: rol de almacén.
- **Productos** — lectura y CRUD (crear/editar/desactivar/reactivar) exigen `ROLES.CATALOGO_GESTION` (`super_admin`, `admin`, `planeacion` — **no** `gerente_produccion`, a pedido del cliente: sigue pudiendo *elegir* un producto ya cargado con `ROLES.INVENTARIO`, pero no gestionar el catálogo).
- **Usuarios** — todo el módulo: solo `super_admin`/`admin` (`ROLES.ADMIN`).
- **Dashboard** — solo `ROLES.ADMIN`.
- **Exportaciones** — la pantalla es solo de Admin; cada export tiene su guard: inventario y movimientos `ROLES.EXISTENCIAS`, pedidos/facturas/clientes rol de ventas, OPs/rollos/despachos a bodegas/materia prima `ROLES.PRODUCCION_GESTION`.
- **Notificaciones** — solo `requireAuth`; cada usuario ve y marca únicamente las suyas.

> Los grupos de roles crecieron respecto de la versión inicial: además de `ADMIN`, `VENTAS`, `ALMACEN`, `PRODUCCION_GESTION`, `OPERARIOS`, `CALIDAD` y `AUDITORIA`, hoy existen `CIERRE_OP`, `INVENTARIO`, `EXISTENCIAS`, `CATALOGO_GESTION` y `DESPACHOS_LECTURA` (`server/src/middleware/auth.ts`, objeto `ROLES`). Cada uno separa un permiso que antes estaba mezclado con otro, a pedido del cliente (p. ej. "puede elegir un producto para una OP" ya no implica "puede ver cuánto stock hay" ni "puede editar el catálogo").

`GET /api/auth/me` no exige rol, pero sí token. `super_admin` y `admin` siempre pasan.

## Formato de errores

| Código | Cuándo | Body |
|---|---|---|
| 400 | Body inválido (zod), parámetro de URL inválido o regla de negocio fallida | `{ "error": ..., "details": {...} }` o `{ "error": "mensaje" }` |
| 401 | Token no provisto, inválido o expirado | `{ "error": "..." }` |
| 403 | Rol sin permiso, o estación no asignada al rol de operario | `{ "error": "..." }` |
| 404 | Recurso no encontrado | `{ "error": "..." }` |
| 423 | Login: cuenta bloqueada o se bloquea por intentos fallidos | `{ "error": "..." }` |

## Referencia de endpoints

### Auth

| Método | Ruta | Cuerpo | Descripción |
|---|---|---|---|
| POST | `/api/auth/login` | `{ email, password, totpToken? }` | Valida credenciales. Respuesta `{ token, user }`. Si el usuario tiene 2FA y no manda `totpToken` → `200 { requires2fa: true }`. 5 fallos seguidos bloquean la cuenta 15 min (`423`). También rechaza `401` si el usuario fue desactivado (`active: false` en el CRUD de Usuarios), con el mismo mensaje genérico que credenciales inválidas |
| GET | `/api/auth/me` | — | Datos del usuario actual desde el token |
| POST | `/api/auth/forgot-password` | `{ email }` | Crea un token de reseteo de 1 h y envía el link por email (o lo imprime en consola sin `RESEND_API_KEY`). Respuesta idéntica exista o no el correo |
| POST | `/api/auth/reset-password` | `{ token, newPassword }` | Valida el token hasheado, actualiza la contraseña y marca el token usado (transaccional, un solo uso) |
| POST | `/api/auth/2fa/setup` | — | Genera el secret TOTP y devuelve el QR (`qrCodeDataUrl`) sin activarlo aún. Devuelve `400` si el 2FA ya está activado (hay que pasar por `/2fa/disable` primero) |
| POST | `/api/auth/2fa/verify` | `{ token }` | Confirma un código TOTP de 6 dígitos y activa el 2FA |
| POST | `/api/auth/2fa/disable` | `{ token }` | Desactiva el 2FA (valida el código vigente) |

```bash
# login con 2FA (primero responde requires2fa → enviar totpToken)
curl -X POST http://localhost:4000/api/auth/login \
  -H "Content-Type: application/json" \
  -d '{"email":"despacho@empresa.com","password":"password123","totpToken":"123456"}'

# recuperación de contraseña
curl -X POST http://localhost:4000/api/auth/forgot-password \
  -H "Content-Type: application/json" -d '{"email":"despacho@empresa.com"}'
```

### Clientes (CRM)

| Método | Ruta | Cuerpo | Descripción |
|---|---|---|---|
| GET | `/api/clients` | — | Lista clientes activos, ordenados por nombre (incluye `avatarUrl`, `viewCount`, `lastViewedAt`) |
| POST | `/api/clients` | `{ name, contactInfo?, creditLimit? }` | Crea un cliente (rol de ventas). Nace **arriba del ranking** "Frecuentes" (máximo actual + 1) y con el umbral del ciclo ya alcanzado |
| PATCH | `/api/clients/:id` | `{ name?, contactInfo?, creditLimit? }` | Edita datos del cliente |
| POST | `/api/clients/:id/avatar` | multipart `avatar` (JPG/PNG/WEBP, ≤2 MB) | Sube o reemplaza la foto de perfil; setea `avatarUrl`. Borra el avatar anterior tras persistir |
| POST | `/api/clients/:id/visit` | — | Registra una visita a la ficha (motor "Frecuentes"): +1 interacción. Al llegar al umbral 5 sube `viewCount` al máximo+1 y consume el boost. Respuesta `{ viewCount, lastViewedAt, cycleInteractions }` |
| PATCH | `/api/clients/:id/credit-limit` | `{ creditLimit }` | Edita el límite de crédito manual |
| DELETE | `/api/clients/:id` | — | Desactiva el cliente (`active: false`, soft delete: conserva facturas/cotizaciones/pedidos y deja de aparecer en listas) |
| GET | `/api/clients/:id/cartera` | — | Saldo pendiente calculado (total facturado no anulado − pagos) + `facturasPendientes` (cada una con `saldo`, `dueDate` y `vencida`: `true` si `dueDate` ya pasó y todavía tiene saldo) |
| GET | `/api/clients/contacts` | — | **Lista global** de contactos con la empresa relacionada (nombre, `avatarUrl`, `viewCount`, `lastViewedAt`) — pantalla CRM "Contactos" |
| GET | `/api/clients/:id/contacts` | — | Contactos del cliente (principal primero) |
| POST | `/api/clients/:id/contacts` | `{ name, position?, phone?, email?, isPrimary? }` | Crea un contacto. Si `isPrimary: true`, desmarca los demás en una transacción |
| PATCH | `/api/clients/:id/contacts/:contactId` | `{ name, position?, phone?, email?, isPrimary? }` | Edita un contacto (misma validación que el alta). Si `isPrimary=true`, desmarca los demás en una transacción |
| DELETE | `/api/clients/:id/contacts/:contactId` | — | Borra un contacto; si era principal, asigna el más reciente restante |
| GET | `/api/clients/:id/addresses` | — | Lista direcciones del cliente |
| POST | `/api/clients/:id/addresses` | `{ label, addressLine, city?, region?, postalCode?, isPrimary?, notes? }` | Crea una dirección (principal exclusivo por transacción) |
| DELETE | `/api/clients/:id/addresses/:addressId` | — | Borra una dirección |
| GET | `/api/clients/:id/interactions` | — | Historial de interacciones |
| POST | `/api/clients/:id/interactions` | `{ type, description }` | Registra una interacción (`llamada` / `email` / `reunion` / `nota`) |
| POST | `/api/clients/contacts/:contactId/visit` | — | Visita a un contacto (frecuencia **propia** del contacto, mismo motor que clientes) |
| GET | `/api/clients/:id/top-products` | `?limit=` (máx 20, por defecto 5) | Top de productos **calculados** del historial real de pedidos del cliente (frecuencia y cantidad total, de la versión vigente de cada pedido) |
| GET | `/api/clients/:id/manual-products` | — | Productos que el cliente pide, **cargados a mano** (aparte de los calculados arriba) — para un cliente nuevo sin pedidos todavía, o para dejar registrado lo que pedía antes de este sistema |
| POST | `/api/clients/:id/manual-products` | `{ productId, quantity?, notes? }` | Crea o actualiza (upsert) un producto manual del cliente. Cargar el mismo producto dos veces actualiza cantidad/notas en vez de duplicar |
| DELETE | `/api/clients/:id/manual-products/:manualProductId` | — | Borra un producto manual del cliente |

```bash
curl http://localhost:4000/api/clients -H "Authorization: Bearer <token>"
curl http://localhost:4000/api/clients/1/cartera -H "Authorization: Bearer <token>"

curl -X POST http://localhost:4000/api/clients/1/contacts \
  -H "Authorization: Bearer <token>" -H "Content-Type: application/json" \
  -d '{"name":"María","position":"Compras","phone":"3001234","email":"maria@acme.com","isPrimary":true}'
```

Reglas de validación: en los endpoints de **contactos**, el `:id` debe ser numérico (`>0`); si no → `400`, y el recurso debe existir → `404`. Los endpoints de direcciones, interacciones, cartera y límite de crédito no replican esa validación de `:id`. El email del contacto se valida con zod.

### Inventario

| Método | Ruta | Query/Param | Descripción |
|---|---|---|---|
| GET | `/api/inventory` | `?category=rollos_fuelle` (opcional) | Stock de todos los productos (o filtrado por categoría). Incluye `currentStock`, `reservedStock` (fabricado para un cliente y todavía no despachado), `availableStock` (`currentStock − reservedStock`, puede ser negativo si hay un descuadre), `minStock`, `belowMinimum` |
| GET | `/api/inventory/extrusion-rolls` | — | (rol de Existencias) Rollos de Extrusión con material sin consumir, por producto: `rollCount`, `totalKg` (saldo real: peso − consumido + ajustes; los agotados no cuentan), `general` (OP sin cliente) y `clients` (OP con cliente, con su nombre, rollos y kilos). **No suma a `currentStock`**: es material que se consume en las OPs derivadas, y el producto terminado suma al aprobar Calidad |
| GET | `/api/inventory/client-reservations` | — | (rol de Existencias) "Rollos para clientes": cada reserva abierta con `dispatchId`, `status`, `client`, `productionOrder` (`id`, `orderNumber`, `station`), `approvedAt`, `items`, `reservedQuantity` (lo que falta despachar) y `rolls` (`code`, `weightKg` producido). Ver [08 — Reglas de negocio](08-workflow.md#reservas-para-clientes) |
| GET | `/api/inventory/alerts` | — | Solo productos bajo el stock mínimo |
| GET | `/api/inventory/products` | — | Catálogo de productos activos |
| GET | `/api/inventory/movements` | `?productId=&movementType=&page=&pageSize=` (rol almacén) | Historial paginado de `InventoryMovement` (`pageSize` tope 200, default 50). Devuelve `{ items, total, page, pageSize }`; cada item trae `origin: { label, link? }` con de dónde salió (OP aprobada en Calidad o su reversión, despacho, carga de producción, ajuste manual) |

### Materia prima

Catálogo e inventario de insumos de Extrusión (BAJA, ALTA, BIODEGRADABLE, LINEAL, PIGMENTO, TERMO, SECANTE, ANTIBLOCK, AGLUTINADO, PELETIZADO — sembrados con esos códigos, ver `services/opTemplates.ts`). El stock se descuenta **solo** automáticamente: al cerrar una OP de Extrusión (`POST /production-orders/:id/close`), por cada fila de `specs.materiaPrima` con `kg` cargado se busca una `RawMaterial` cuyo `code` sea igual al `ref` de la fila y se resta ese kg — si no matchea ninguna, se avisa en `skippedRawMaterialRefs` de la respuesta pero **no bloquea** el cierre (la OP ya tiene rollos reales).

| Método | Ruta | Cuerpo | Descripción |
|---|---|---|---|
| GET | `/api/raw-materials` | — | Catálogo completo (incluye inactivos), rol INVENTARIO |
| GET | `/api/raw-materials/stock` | — | Stock por insumo con `currentStock`, `minStock`, `belowMinimum` |
| GET | `/api/raw-materials/alerts` | — | Solo insumos activos bajo el mínimo |
| GET | `/api/raw-materials/movements` | `?rawMaterialId=&page=&pageSize=` | Historial paginado de `RawMaterialMovement` |
| POST | `/api/raw-materials` | `{ code, name?, minStock? }` | Crea un insumo (gestión de producción). `409` si el código ya existe |
| PATCH | `/api/raw-materials/:id` | `{ code?, name?, minStock? }` | Edita un insumo |
| DELETE | `/api/raw-materials/:id` | — | Desactiva (soft delete) |
| POST | `/api/raw-materials/:id/reactivate` | — | Reactiva |
| POST | `/api/raw-materials/:id/adjust` | `{ quantity, notes? }` | Entrada manual (`quantity > 0`, movimiento `compra`) o ajuste (`quantity < 0`, movimiento `ajuste`) |

### Producción

| Método | Ruta | Cuerpo | Descripción |
|---|---|---|---|
| POST | `/api/production/entries` | `{ sku, labelCode?, operatorName, clientName?, measure?, kilos, driverName?, observations? }` | Alta manual (almacén o gestión de producción). Crea la entrada + movimiento de entrada en una transacción |
| POST | `/api/production/import/preview` | `multipart/form-data`: campo `file` (xlsx/xls/csv, máx 10 MB) | Parsea y devuelve preview (filas válidas/inválidas) sin persistir. Exige almacén o gestión de producción (igual que `entries` e `import/confirm`) |
| POST | `/api/production/import/confirm` | `{ filename, rows: [...] }` | Persiste solo las filas válidas. Registra en `import_logs`. Devuelve `{ processed, failed, errors }` |

**Formato esperado del Excel/CSV** (columnas): `SKU | Etiqueta | Operario | Cliente | Medida | Kilos | Conductor | Observaciones`.

```bash
curl -X POST http://localhost:4000/api/production/import/preview \
  -H "Authorization: Bearer <token>" -F "file=@/ruta/reporte.csv"
```

### Órdenes de producción (OP)

Modelo: **una OP por proceso** (Extrusión / Impresión / Sellado / Precorte), replicando los formatos en papel del cliente. Extrusión es el proceso base; de ella se **derivan** las OPs de los procesos siguientes (`parentOrderId`). Toda la cadena derivada comparte el mismo `orderNumber` del padre raíz — es "una OP, un número", aunque cada estación siga siendo su propia fila con sus propios rollos/specs. Cada OP lleva sus specs de plantilla (`specs`, JSON — ver `services/opTemplates.ts`) y su **registro acumulativo de rollos** (`production_rolls`).

**Una OP nace en `borrador`, sin proceso asignado** (`station: null`): Gestión todavía tiene que cargar materia prima, medidas, cliente y referencia. Un operario puro nunca ve una OP en `borrador` (ni en el listado ni en el detalle: le devuelve `404`). El ciclo:

```
POST / o POST /from-pedido-item/:id   →   status: borrador, station: null
POST /:id/derive { station: "extrusion" }   →   asigna Extrusión (misma fila, no crea una nueva)
POST /:id/release                            →   status: pendiente (ya visible/operable para planta)
POST /:id/derive { station: "sellado" }, etc. →   crea la OP hija del siguiente proceso (nace en "pendiente")
POST /:id/close                              →   finalizada (Extrusión) o pendiente_calidad (Impresión/Sellado/Precorte)
POST /:id/quality-check                      →   finalizada + inventario, o detenida
```

| Método | Ruta | Cuerpo | Descripción |
|---|---|---|---|
| GET | `/api/production-orders` | `?status=` `?station=` (opcionales) | Lista OPs con producto, cliente, rollos (para sumar kg), OP padre y derivadas (en el orden real en que se derivaron), por fecha desc. A un operario puro nunca le muestra las OPs en `borrador` |
| GET | `/api/production-orders/pending-planning` | — | **Cola de Planeación** (gestión de producción): ítems de pedidos `aprobado`/`en_produccion` que aún no tienen OP. Devuelve `pedidoVersionItemId`, `pedidoId`, `pedidoOrderNumber`, `clientName`, `productId`, `productName`, `productSku`, `quantity`, `measure` |
| GET | `/api/production-orders/reports/por-operario` | `?from=&to=` (YYYY-MM-DD, por defecto últimos 7 días) `?station=` | (gestión de producción) Cuadre de kg cargados por operario y día: agrupa los rollos ya registrados (sin que nadie tipee nada nuevo) por operario + día calendario + estación, con conteo de rollos, kg producidos y kg de desperdicio |
| GET | `/api/production-orders/rolls/by-code/:code` | — | Resuelve un rollo por el código de su etiqueta QR (`EXT-12`, `PRE-30`... — ver más abajo "Numeración de rollos"). Devuelve además `remainingKg`: el saldo que le queda al rollo como rollo madre. Sigue resolviendo el formato viejo `RL-<id>` de etiquetas ya impresas antes de la numeración por estación |
| GET | `/api/production-orders/:id` | — | **Detalle completo**: producto, cliente, rollos (con su rollo madre), adjuntos, la **cadena completa** de derivación (`chain`, todas las etapas que comparten `orderNumber`), resultado de Calidad, pedido/cliente de origen, stock actual por ubicación del producto (`warehouseLocations`) y los últimos 5 ítems de despacho de ese producto (`recentDispatchItems`) — no es trazabilidad por lote, es la foto actual del producto (el stock es fungible, no queda atado a la OP que lo produjo). Cada rollo trae `consumedAsSource`: los rollos hijos que salieron de él (`quantityKg` y `roll` con `id`, `station`, `stationSequence` y su `productionOrder`). En una OP derivada abierta, `availableSourceRolls`: rollos de la OP padre con saldo que están en la bodega de su estación (`status: "en_bodega"`) o en camino hacia ella (`"en_transito"`, con `carrierName`) — informativo, igual hay que escanearlos |
| POST | `/api/production-orders` | `{ station?, productId, clientId?, quantityPlanned, measure?, specs?, notes? }` | Crea una OP en `borrador`, con numeración `OP-00001` (gestión de producción). `station` normalmente se omite: se asigna después con `POST /:id/derive` |
| POST | `/api/production-orders/from-pedido-item/:pedidoVersionItemId` | — | Genera la OP de un ítem de pedido, en `borrador` y sin proceso, con el cliente del pedido. `404` si el ítem no existe; `400` si ya tiene OP, o si la versión del pedido ya no es la vigente, o si el pedido no está `aprobado`/`en_produccion` |
| POST | `/api/production-orders/:id/release` | — | (gestión de producción) **Libera** una OP `borrador` a planta: pasa a `pendiente` y queda visible/operable para los operarios de su estación. `400` si ya fue liberada o si todavía no tiene proceso asignado (primero hay que derivarla a Extrusión) |
| POST | `/api/production-orders/:id/derive` | `{ station, quantityPlanned?, measure?, specs?, notes? }` | (gestión de producción) **Deriva** la OP. Si la OP todavía no tiene proceso (`station: null`), este mismo endpoint se lo asigna (debe ser `"extrusion"`, y actualiza la fila existente, no crea una hija). Si ya tiene proceso, crea una OP **hija** en `pendiente`: grafo válido extrusión → impresión/sellado/precorte, y entre Impresión, Sellado y Precorte en cualquier orden (nada vuelve a Extrusión ni a la misma estación); `400` si la OP está en `borrador` (hay que liberarla primero), si ya fue derivada antes a esa misma estación, si la derivación no es válida, o si la OP ya se **aprobó en Calidad** (su producto entró al inventario: derivarla contaría dos veces). Derivar deja al padre como etapa intermedia (`isFinalStage: false`); si estaba `pendiente_calidad` (se "cerró" como final y después se pasó a otra estación) vuelve a `finalizada` y sale de la cola de Calidad — la respuesta trae `parentLeftQuality: true`. La hija hereda producto, cliente, medida, specs heredables (color/ancho/fuelles/calibre/etc., ver `inheritSpecs`) y la **cantidad realmente producida** por el padre (no su meta planificada) |
| POST | `/api/production-orders/opening-stock` | `{ productId, clientId?, warehouse, rolls: [{ weightKg, ticket?, operator? }], notes?, orderId?, extrusionOrderRef?, extrusionDate? }` | (gestión de producción) **Ingreso de inventario inicial**: rollos de Extrusión que ya estaban en una bodega, uno por tiquete (1 a 200). Crea una OP de Extrusión `finalizada` con `openingStock: true` (no suma a los kg producidos del dashboard) y un rollo `EXT-n` por tiquete (`label` = número de tiquete). Si `warehouse` no es `extrusion`, cada rollo queda en esa bodega con un despacho ya `recibido` (transportista "Inventario inicial"). Devuelve `{ order, productName, warehouse, totalKg, rolls: [{ id, code, ticket, weightKg, possessionToken, qrDataUrl }] }`: las etiquetas solo se pueden imprimir con esta respuesta (o reemitir). `400` si un tiquete se repite. Desde esa OP se deriva a Sellado/Impresión/... como cualquier otra. También `400` si un tiquete ya se ingresó antes para ese producto. Esa OP **no se reabre ni se cierra** (cerrarla descontaría materia prima que nunca se usó): un rollo mal cargado se borra con `DELETE /:id/rolls/:rollId` mientras no se haya consumido (la meta baja a lo que queda) y se vuelve a ingresar. No cuenta en `GET /reports/por-operario` ni en los kg producidos del dashboard. Con `orderId` los rollos se **suman a esa OP de inventario inicial** (mismo producto y cliente, todavía sin derivar; si no, `400`) en vez de crear otra; la respuesta trae `appended: true` y cada rollo su `rollNumber` dentro de la OP |
| GET | `/api/production-orders/opening-stock-orders?productId=&clientId=` | — | (gestión) OPs de inventario inicial de ese producto y cliente a las que todavía se les pueden sumar rollos (sin derivar): `[{ id, orderNumber, createdAt, rollCount, totalKg }]`. El formulario de ingreso las ofrece para no partir una misma orden en varias OPs |
| PATCH | `/api/production-orders/:id` | `{ specs?, measure?, quantityPlanned?, clientId?, notes?, alertThresholdKg? }` | (gestión de producción) Edita el encabezado/specs mientras la OP esté `borrador` o abierta (`pendiente`/`en_proceso`). `400` si `quantityPlanned` baja de lo ya cargado (peso + desperdicio), o si `alertThresholdKg` es mayor a la meta. Editar `specs` **propaga** los campos heredables a toda la cadena de OPs derivadas ya existentes, no solo a las futuras |
| PATCH | `/api/production-orders/:id/material-para` | `{ materialPara: string \| null }` | (cualquier operario, solo en OPs de **su** estación) Único campo del encabezado que también puede tocar un operario: a qué proceso va a derivar esta OP (`specs.materialPara`) — lo decide el operario de Extrusión al terminar, el resto del encabezado sigue siendo exclusivo de Gestión |
| POST | `/api/production-orders/:id/close` | `{ finalStage? }` | (operario de **esa** estación, `ROLES.CIERRE_OP` — no gestión) **Cierra la etapa** (requiere ≥1 rollo). Extrusión → `finalizada` ("etapa terminada"), sin mover stock de producto (pero sí descuenta su materia prima, ver abajo). Con OPs derivadas → también etapa terminada (`400` si se manda `finalStage: true`). Si no: `finalStage: false` → etapa terminada (`isFinalStage: false`, sin Calidad ni stock) y aviso `op_etapa_terminada` a Gestión; `finalStage: true` o sin mandar (compatibilidad de la API; la pantalla siempre lo manda) → `pendiente_calidad` (`isFinalStage: true`) + notificación a Calidad. Al cerrar Extrusión, descuenta del stock de materia prima el kg cargado en cada fila de `specs.materiaPrima`; si un `ref` no matchea ningún código del catálogo, se avisa en `skippedRawMaterialRefs` de la respuesta sin bloquear el cierre; si no alcanza el stock del insumo, `400` y no cierra |
| POST | `/api/production-orders/:id/send-to-quality` | — | (gestión de producción) Una etapa terminada que en realidad era el producto final pasa a `pendiente_calidad` (`isFinalStage: true`) y avisa a Calidad. `400` si es de Extrusión, si no está como etapa terminada, si ya pasó por Calidad o si tiene OPs derivadas |
| POST | `/api/production-orders/:id/reopen` | — | (gestión de producción) **Reabre** una OP `finalizada`/`pendiente_calidad`/`detenida` a `en_proceso`, para corregir un error. Revierte todo efecto de inventario ya aplicado: si tenía calidad `aprobado`, revierte la entrada de producto terminado y borra el control; si tenía `rechazado`, solo borra el control; si es de Extrusión, revierte la materia prima descontada al cerrar. `400` si ya generó un Despacho **vivo** (no cancelado) para su cliente — hay que cancelar ese despacho primero (`POST /dispatches/:id/cancel`) — o si al revertir la entrada de producto terminado ese stock ya no está completo sin ubicar: el mensaje distingue si está ubicado en un estante (hay que sacarlo en Almacén) de si falta por otro motivo (probablemente se despachó por otro lado) |
| GET | `/api/production-orders/trace/by-code/:code` | — | Resuelve un código físico — QR de rollo (con o sin token de posesión), etiqueta de bulto o número de OP — a `{ kind: "rollo" \| "bulto" \| "op", orderId, rollId }`. Misma regla de visibilidad que `GET /:id`: `404` si la OP es `borrador` y el rol es un operario puro |
| POST | `/api/production-orders/:id/rolls` | `{ date?, machine?, label?, weightKg, wasteKg?, details?, notes?, sourceRollId?, sourceRollIds?, bultoLabelCode? }` | Agrega una fila al **registro acumulativo de rollos**. Un operario solo carga en OPs de **su** estación; `400` si la OP no está abierta o no tiene proceso asignado. El turno (`shift`) ya no se manda: se calcula solo de la hora del servidor (6:00–17:59 = "Día", resto = "Noche"). `sourceRollIds` (Sellado/Precorte, reemplaza al `sourceRollId` único de antes) son los rollos madre escaneados en orden — los kilos se reparten agotando el primero antes de tocar el siguiente. `bultoLabelCode` consume una etiqueta física de bulto pre-impresa (ver "Etiquetas de bulto" más abajo) en vez de tipear el número a mano |
| DELETE | `/api/production-orders/:id/rolls/:rollId` | — | (gestión de producción) Borra un rollo cargado por error, solo si la OP sigue abierta. `400` si ya se le sacó material a este rollo en otra estación (hay que borrar primero esas filas) |
| POST | `/api/production-orders/:id/rolls/:rollId/reissue-label` | — | Solo Gestión y Calidad. Genera un token de posesión nuevo, invalida el anterior y devuelve el QR `<prefijo>-<n>-<token>` listo para imprimir. Es la única forma de obtener una etiqueta válida después de crear el rollo: el servidor no guarda el token en texto plano |
| GET | `/api/production-orders/label-sample-qr` | — | QR de muestra (no es de ningún rollo) para Configuración → Prueba de etiquetas: imprimir una etiqueta de cada estación y calibrar la impresora (SAT TT460) sin crear rollos. Cualquier rol de producción |
| GET | `/api/printers` | — | Impresoras de etiquetas activas con `online` (el puente se reportó hace < 30 s), para elegir dónde imprimir. Roles de producción y Calidad. Nunca devuelve el token del puente |
| GET | `/api/printers/admin` | — | (gestión de producción) Todas las impresoras con sus últimos 15 trabajos |
| POST | `/api/printers` | `{ name, labelWidthMm (20-112), labelHeightMm (20-300), dpi?, stations? }` | (gestión) Alta. Devuelve `agentToken` (`psa_...`) **una sola vez**: solo se guarda su hash. Con él se descarga el puente (Configuración → Impresoras) |
| PATCH | `/api/printers/:id` | igual, parcial, + `active` | (gestión) Edita / desactiva |
| POST | `/api/printers/:id/token` | — | (gestión) Token nuevo para el puente; el anterior deja de servir |
| POST | `/api/print-jobs/rolls` | `{ printerId, rolls: [{ rollId, token }] }` (1-50) | Encola etiquetas ZPL de rollos (`services/labelZpl.ts`, al tamaño de la etiqueta de esa impresora). `token` = token de posesión que vino al crear el rollo o al reemitir su etiqueta; `403` si no coincide. Roles de producción y Calidad |
| POST | `/api/print-jobs/test` | `{ printerId, station }` | Encola la etiqueta de muestra de esa estación |
| GET | `/api/print-jobs?ids=1,2` | — | Estado de esos trabajos (`pendiente`/`enviado`/`impreso`/`error`). Un pendiente que nadie recoge en 15 min, o recogido sin confirmar en 3 min, pasa a `error` |
| POST | `/api/print-agent/poll` | `{ hostname?, printer? }` | **Puente de impresión** (Authorization: `Bearer psa_...`, sin sesión de usuario). Marca la impresora en línea y entrega hasta 10 trabajos pendientes con su `zpl` (pasan a `enviado`) |
| POST | `/api/print-agent/jobs/:id/result` | `{ ok, error? }` | Puente: resultado del trabajo; se borra su ZPL (lleva el token de posesión del rollo). `404` si no es de su impresora o ya se cerró |
| POST | `/api/production-orders/:id/quality-check` | `{ result: "aprobado" \| "rechazado", observations? }` | **Calidad**: aprueba o rechaza una OP final en `pendiente_calidad` (una sola vez por OP). Si aprueba: genera la entrada de inventario con la **suma de kg de los rollos** y finaliza la OP; **si la OP tiene un cliente asignado** (el "destino" de la OP), además genera automáticamente un `Dispatch` en `pendiente` para ese cliente con el producto y la cantidad ya cargados (Almacén solo confirma la salida física) y notifica a `ROLES.ALMACEN`. Si rechaza: la OP queda `detenida` sin tocar stock y notifica a `ROLES.PRODUCCION_GESTION` |
| GET | `/api/production-orders/:id/report.pdf` | — | **Reporte consolidado** en PDF con el layout del formato en papel (encabezado, materia prima con kg calculados, specs, rollos, totales, operarios por turno, adjuntos) |
| GET | `/api/production-orders/:id/attachments` | — | Adjuntos de la OP |
| POST | `/api/production-orders/:id/attachments` | multipart `file` | Sube un adjunto (máx 10 MB) |
| GET | `/api/production-orders/:id/attachments/:attachmentId/download` | — | Descarga un adjunto |
| DELETE | `/api/production-orders/:id/attachments/:attachmentId` | — | (gestión de producción) Borra un adjunto subido por error |

**El "destino" de la OP** es simplemente su `clientId`: sin cliente, el producto aprobado por Calidad entra a inventario general (estantería); con cliente, entra a inventario **y** genera el despacho automático de arriba. `clientId` se edita con `PATCH /:id` mientras la OP esté abierta.

**Rollo madre con saldo vivo (Sellado/Precorte)**: un rollo grande de Extrusión (45, 50, 70 kg) se monta en la máquina y de ahí salen varios rollos chicos hasta agotarlo, en vez de consumirse entero de una sola vez. Cada fila nueva descuenta del saldo del/los rollo(s) madre escaneados (`sourceRollIds`, en el orden en que se escanearon); si el rollo chico se pasa del saldo que quedaba, el excedente sale del siguiente rollo madre de la lista. `GET /rolls/by-code/:code` devuelve `remainingKg` para que el operario sepa cuánto le queda antes de tener que montar el próximo. El reparto real en kilos queda en la tabla `roll_consumptions` (ver [04 — Base de datos](04-database.md)).

**Numeración de rollos por estación**: cada estación numera su propio código desde 1 (`EXT-1`, `EXT-2`... `PRE-1`, `PRE-2`...), en vez de compartir un contador global — antes sacar un rollo de Extrusión después de uno de Precorte podía saltar de `EXT-70` a `PRE-71`. Las etiquetas físicas viejas (formato `RL-<id>`) impresas antes de este cambio siguen resolviendo con `GET /rolls/by-code/:code`.

```bash
curl -X POST http://localhost:4000/api/production-orders/1/rolls \
  -H "Authorization: Bearer <token>" -H "Content-Type: application/json" \
  -d '{"operatorName":"Juan","machine":"2","label":"R-100","weightKg":250,"details":{"pResistencia":"SI"}}'
```

### Etiquetas de bulto (`/api/bulto-labels`)

Etiqueta física de bulto **pre-impresa** con QR (Sellado): a diferencia del rollo (que el sistema crea como subproducto de cargar la fila), la etiqueta existe primero en el mundo real — Gestión genera un lote, se imprime, y se reparte a mano a cada operario antes de armar bultos. El operario escanea la que usó (`bultoLabelCode` en `POST /production-orders/:id/rolls`) en vez de tipear el número "E. BULTO"; una vez usada no se puede volver a escanear.

| Método | Ruta | Cuerpo | Descripción |
|---|---|---|---|
| GET | `/api/bulto-labels` | `?status=disponible\|usada` (opcional) | Lista etiquetas, para armar la hoja de impresión de las disponibles |
| POST | `/api/bulto-labels/generate` | `{ count }` (1–500) | (gestión de producción) Genera un lote de etiquetas nuevas en blanco, numeración `EXT-00001` consecutiva |
| GET | `/api/bulto-labels/:id/qr` | — | QR imprimible de una etiqueta (`{ code, status, qrDataUrl }`) |
| GET | `/api/bulto-labels/by-code/:code` | — | Resuelve el código escaneado a la etiqueta, para confirmar cuál se está tomando antes de cargar el rollo |

### Despacho a bodegas (`/api/roll-transfers`)

Traslado de un rollo desde su estación (Extrusión, Impresión) a la bodega de otra estación (Impresión, Sellado, Precorte), en dos pasos. Los dos escanean el QR completo del rollo (código + token de posesión, ver `rollPossessionToken.ts`): transportar exige tener el rollo en la mano, igual que consumirlo. Roles: `ROLES.DESPACHO_BODEGAS` (operarios de cualquier estación, gestión de producción y `almacen_despachos`).

1. **Salida**: `mode: "entrega"` = el operario de origen escanea y tipea a quién se lo entrega (`carrierName`, se guarda normalizado: espacios de más afuera y mayúscula inicial por palabra, así el mismo transportista no queda escrito de varias formas). `mode: "retiro"` = quien se lo lleva lo escanea con su cuenta (el `carrierName` enviado se ignora y queda el nombre de la cuenta). El servidor guarda `dispatchedKg`: el saldo real del rollo al salir.
2. **Recepción**: el operario de la bodega destino escanea el mismo QR cuando le llega. Un operario solo recibe en la bodega de su estación. Opcionalmente registra `receivedKg` (lo que marcó la balanza); si difiere de `dispatchedKg` más de 0,5 kg, se notifica a Gestión (`despacho_diferencia_peso`).

**Regla de consumo (Gestión, 2026-09-26)**: un rollo solo se consume en la estación donde está físicamente (`services/rollLocation.ts`): en la bodega del último despacho recibido, o en su estación de origen si nunca se movió. Para usarlo en otra estación primero hay que despacharlo y recibirlo allá. `POST /production-orders/:id/rolls` lo verifica dentro de la transacción, con el rollo bloqueado (el mismo lock que toma el despacho, así un despacho simultáneo no se cuela), y `GET /production-orders/rolls/by-code/:code?forStation=` avisa ya al escanear.

La hora es siempre la del servidor. `clientTimezone` (IANA, ej. `America/Bogota`) y `clientUtcOffsetMinutes` son la zona horaria del celular que escaneó, y sirven para mostrar la hora tal como la vio el operario.

| Método | Ruta | Cuerpo | Descripción |
|---|---|---|---|
| GET | `/api/roll-transfers` | `?status=en_transito\|recibido&toStation=&fromStation=&from=YYYY-MM-DD&to=YYYY-MM-DD` | Historial (los últimos 300, lo más nuevo primero), con `rollCode` legible |
| GET | `/api/roll-transfers/carriers` | — | Nombres de transportistas ya usados (más recientes primero), para sugerirlos al despachar |
| GET | `/api/roll-transfers/carriers/last-mine` | — | `{ carrierName }`: el último transportista que registró esta cuenta en modo `entrega` (o `null`). La pantalla lo precarga |
| GET | `/api/roll-transfers/inventory` | — | Inventario de bodegas: por cada bodega (Extrusión, Impresión, Sellado, Precorte y la **Bodega principal**, `station: "principal"`) los rollos que hay hoy (código, OP, producto, peso, saldo, desde cuándo, `days`, `stale` si lleva 7 días o más, último conteo, `pendingTo`: estaciones con OP derivada abierta de su OP que lo esperan y donde todavía no está), totales, cuántos tiene en camino y `staleTransitCount`; y la lista `inTransit` (cada uno con `hours` y `stale` si lleva `staleTransitHours` = 24 h o más sin recibirse). Incluye (a) los rollos de Extrusión e Impresión que alimentan a otra estación y todavía tienen saldo, y (b) el **producto terminado** (Sellado y Precorte, `finished: true`) que todavía no salió hacia un cliente: nace en la bodega de su estación con `pendingReturn: true` (falta devolverlo a la principal) y, ya en la principal, `pendingReturn: false` (ahí no se marca "parado"). Su `remainingKg` es lo que produjo. Cada bodega trae `pendingReturnCount`. Un rollo que salió en un despacho a cliente no cancelado deja de aparecer |
| POST | `/api/roll-transfers/rolls/:rollId/count` | `{ countedKg, notes }` | (gestión de producción) Ajuste por conteo físico: el saldo del rollo pasa a `countedKg` (≥ 0; 0 = ya no está). `notes` obligatorio. 400 si está en camino o es producto terminado (Sellado/Precorte). Devuelve `{ previousKg, newKg, deltaKg }` |
| GET | `/api/roll-transfers/scan/:code?token=` | — | Rollo escaneado + `remainingKg`, `destinations` (según `DERIVATIONS` y, desde Impresión, Sellado y Precorte, también `"principal"`; sin la bodega donde ya está), `inMainWarehouse` (ya está en la principal: de ahí sale al cliente, no tiene destinos), `expectingStations` (destinos con OP derivada abierta — `pendiente`/`en_proceso` — de la OP del rollo), `materialPara` (el "Material para" de la OP, como estación, o `null`), `openTransfer` (despacho en tránsito, si hay) y `lastTransfer`. 403 si el token no matchea |
| POST | `/api/roll-transfers` | `{ code, token, toStation, mode, carrierName?, notes?, clientTimezone, clientUtcOffsetMinutes }` | Registra la salida. `toStation` puede ser `"principal"` (devolución a la bodega principal: solo para rollos de Impresión, Sellado y Precorte; no desde Extrusión). 400 si el destino no es uno de los permitidos, es la bodega donde el rollo ya está, o el rollo ya se consumió entero. `fromStation` es la bodega del último despacho recibido (o la estación de origen si nunca se movió); 409 si ya hay un despacho en tránsito de ese rollo |
| POST | `/api/roll-transfers/:id/receive` | `{ code, token, notes?, receivedKg?, clientTimezone, clientUtcOffsetMinutes }` | Registra la recepción. 403 si el operario es de otra estación o si el destino es la bodega principal (la reciben Almacén o Gestión, no un operario); 409 si ya se recibió. Si viene `receivedKg`, el saldo del rollo pasa a ser ese peso (ajuste `recepcion`); si difiere de `dispatchedKg` en más de 0,5 kg, además avisa a Gestión. Si difiere en más de 5 kg o el 10 % de lo despachado (lo mayor), se toma como error de tipeo: queda registrado pero NO se ajusta el saldo (`balanceNotAdjusted: true`) y se avisa a Gestión. En un rollo **terminado** (Sellado/Precorte) el peso se registra y se avisa la diferencia, pero no se corrige ningún saldo (no tiene: su peso es lo que produjo, y es el que va al despacho del cliente) |
| DELETE | `/api/roll-transfers/:id` | — | (gestión de producción) Anula un despacho registrado por error. Solo si sigue en tránsito: uno ya recibido no se borra |

**Corregido en QA**: `POST /:id/rolls` (registro de rollos, ver arriba) no chequeaba si el rollo madre escaneado tenía un despacho `en_transito` abierto — se podía escanear y consumir un rollo que salió hacia otra bodega sin que nadie hubiera confirmado que llegó, dejando el paso de "Recibir" en los hechos opcional. Ahora, mientras el rollo esté `en_transito`, consumirlo como insumo se rechaza con 400 hasta que se confirme la recepción. También se corrigió un error de build (`resolveScannedRoll` sin tipo de retorno explícito hacía fallar `tsc`/`npm run build --workspace=server`) y se agregaron 2 rollos de ejemplo (uno `recibido`, otro `en_transito`) al seed para que la pantalla no arranque vacía.

### Despachos

Un despacho puede nacer manual (`POST /`, Almacén) o **automático**: al aprobar Calidad una OP con cliente asignado, se crea solo (ver "Órdenes de producción" arriba, `POST /production-orders/:id/quality-check`) — en ese caso queda enlazado a la OP (`Dispatch.productionOrderId`), lo que además bloquea reabrir esa OP mientras el despacho siga vivo.

| Método | Ruta | Cuerpo/Query | Descripción |
|---|---|---|---|
| GET | `/api/dispatches` | `?clientId=1&status=abiertos\|pendiente\|en_proceso\|despachado\|cancelada&limit=30` | (almacén o ventas) Lista despachos (cliente + ítems con producto y sus rollos + `productionOrder` `{ id, orderNumber }` si lo generó Calidad desde una OP con cliente), por fecha desc. `abiertos` = pendiente + en proceso. `limit` (tope 200) trae solo los primeros; sin `limit`, todos |
| GET | `/api/dispatches/:dispatchId` | — | (almacén o ventas) Detalle de un despacho, para abrirlo y para la remisión impresa: cliente con su dirección y contacto principales, ítems con producto, estante de salida y rollos (`code`, `weightKg`, quién lo escaneó), `productionOrder`, `createdBy`. `404` si no existe |
| GET | `/api/dispatches/by-roll/:code?token=` | — | (almacén o ventas) A qué despacho(s) abierto(s) puede ir un rollo escaneado: `{ code, targets: [{ dispatchId, itemId, clientName, reserved, quantityRequested }], reason }`. Primero la reserva de su OP; si no, despachos a mano abiertos del producto (de su cliente, o de cualquiera si es stock libre) — solo si la OP está aprobada en Calidad. `reason` dice por qué no hay ninguno (ya salió, sin aprobar, sin despacho). `400` si el token no es válido |
| GET | `/api/dispatches/summary-by-client` | — | (almacén o ventas) Por cliente + producto: lo despachado (cantidad total, número de despachos y fecha del último; sin cancelados) y lo que falta despacharle (`pendingQuantity`: ítems sin salir de despachos abiertos; `reservedQuantity`: de eso, lo que ya está fabricado y reservado). Un cliente con solo pendientes aparece con total 0 |
| POST | `/api/dispatches` | `{ clientId, items: [{ productId, quantityRequested, labelCode?, notes? }] }` | Crea un despacho con sus ítems (almacén). `404` si el cliente o algún producto no existen; `400` si algún producto está desactivado |
| GET | `/api/dispatches/:dispatchId/items/:itemId/rolls` | — | (almacén o ventas) Rollos/bultos que se pueden despachar en ese ítem: `{ reserved, rolls: [{ id, code, label, weightKg, orderNumber, origin: "cliente"\|"stock" }] }`. En la reserva de un cliente (`reserved: true`) son los rollos de su OP; en un despacho a mano, el stock libre del producto (OPs sin cliente aprobadas en Calidad) más los de OPs de ese mismo cliente. Nunca los que ya salieron en un despacho no cancelado |
| PATCH | `/api/dispatches/:dispatchId/items/:itemId` | `{ quantityDispatched, locationId?, rolls?: [{ code, token }] }` | (almacén) Marca un ítem despachado. Descuenta stock (del total y, si se manda `locationId`, también de esa ubicación puntual) y actualiza el estado del despacho, en una transacción. `400` si se pide despachar más de lo solicitado, si el despacho está `cancelada`, si la ubicación indicada no tiene suficiente cantidad, o si un despacho que no es la reserva de un cliente se quiere llevar stock reservado ("Solo hay X kg libres de …: el resto está reservado para Cliente (kg, OP)"). **Rollos** (`rolls`, el código y el token del QR de cada uno): en la reserva de un cliente son **obligatorios** si su OP tiene rollos disponibles (400 "Escaneá los rollos que salen…"); en un despacho a mano son opcionales. Se rechaza (400, sin tocar nada) un rollo con token falso, repetido, que ya salió en otro despacho, de otra OP (en una reserva), de otro cliente o sin aprobar en Calidad (a mano), o si en un producto por kg los rollos no suman `quantityDispatched`. **Despacho parcial:** si `quantityDispatched` es menor a lo pedido, el ítem queda con lo que salió y lo que falta se crea como un ítem pendiente nuevo del mismo despacho (sigue reservado); la respuesta trae `partial: { remainingItemId, remaining }` |
| POST | `/api/dispatches/:dispatchId/cancel` | — | (almacén) **Cancela** un despacho. Si ya tenía ítems marcados como despachados, revierte esos movimientos de stock (y de la ubicación de origen, si se había cargado una) dentro de la misma transacción. El histórico de `quantityDispatched` de cada ítem no se borra — solo cambia el estado del despacho. `400` si ya estaba cancelado |

Cuando el `PATCH` de un ítem deja el despacho en `despachado` (recién en ese momento, no en reintentos posteriores), el sistema intenta avisar por WhatsApp al contacto principal del cliente (`services/whatsapp.ts`, `sendWhatsAppMessage`). El resultado del intento queda **guardado en el despacho**, no solo en un log de servidor: `notifiedAt` sin `notifyError` significa que se mandó bien; `notifyError` con un mensaje (p. ej. "El cliente no tiene teléfono de contacto cargado") significa que no se pudo avisar. Sin `WHATSAPP_ACCESS_TOKEN`/`WHATSAPP_PHONE_NUMBER_ID` configuradas, el envío queda en modo no-op silencioso (igual que `email.ts` sin `RESEND_API_KEY`), pero igual queda su constancia en `notifyError`.

```bash
curl -X PATCH http://localhost:4000/api/dispatches/1/items/2 \
  -H "Authorization: Bearer <token>" -H "Content-Type: application/json" \
  -d '{"quantityDispatched":25,"locationId":3}'

curl -X POST http://localhost:4000/api/dispatches/1/cancel -H "Authorization: Bearer <token>"
```

### Productos

| Método | Ruta | Cuerpo | Descripción |
|---|---|---|---|
| GET | `/api/products` | — | Catálogo completo, incluidos los productos inactivos (rol `CATALOGO_GESTION`: `super_admin`, `admin`, `planeacion`) |
| GET | `/api/products/:id/label` | — | Etiqueta imprimible: `{ sku, name, category, measure, unit, qrDataUrl }` con QR generado en el servidor |
| POST | `/api/products` | `{ name, category, measure?, measureUnit?, talla?, color?, densidad?, calibre?, unit, minStock, unitPrice? }` (rol `CATALOGO_GESTION`) | Crea un producto (el SKU se genera solo por categoría, consecutivo). `measureUnit` (`Pulgadas`/`Cms.`) aclara en qué unidad viene `measure`; `talla`, `color` (uno de la lista de `GET /api/products/colors`; `400` si no está — se guarda escrito como en la lista), `densidad` (`ALTA`/`BAJA`) y `calibre` son atributos opcionales del producto. El viejo campo libre "Medida de referencia" (`medidaRef`) ya no está en el formulario de creación/edición |
| GET | `/api/products/colors` | — | Lista de colores: la base (Negro, Transparente, Blanco, Rojo, Verde, Verde claro) más los agregados. Cualquier usuario autenticado; la usan el catálogo y el campo Color de las OPs |
| POST | `/api/products/colors` | `{ name }` (rol `CATALOGO_GESTION`) | Agrega un color (se guarda en `app_meta.product_colors`). `201` `{ color, colors }`; si ya existe con otras mayúsculas/tildes, `200` con el existente, sin duplicar. Vale al instante en productos y OPs |
| PATCH | `/api/products/:id` | campos parciales de arriba | Edita un producto. `400` si el body viene vacío; `404`/`409` según corresponda |
| DELETE | `/api/products/:id` | — | Soft delete (`active: false`) |
| POST | `/api/products/:id/reactivate` | — | Reactiva un producto desactivado |

### Usuarios y permisos

| Método | Ruta | Cuerpo | Descripción |
|---|---|---|---|
| GET | `/api/users` | — | Lista usuarios (sin `passwordHash`). Solo `ROLES.ADMIN` |
| POST | `/api/users` | `{ name, email, password (≥8), role }` | Crea un usuario. Hashea la contraseña con bcrypt. `409` si el email ya existe |
| PATCH | `/api/users/:id` | campos parciales de arriba | Edita un usuario. Si viene `password`, la rehashea |
| DELETE | `/api/users/:id` | — | Soft delete (`active: false`), bloquea el login. `400` si el admin intenta desactivarse a sí mismo |
| POST | `/api/users/:id/reactivate` | — | Reactiva un usuario desactivado |

### Almacén / WMS

| Método | Ruta | Cuerpo | Descripción |
|---|---|---|---|
| GET | `/api/warehouse/locations` | — | Lista ubicaciones de bodega (sin `publicToken`) |
| POST | `/api/warehouse/locations` | `{ code, label }` | Crea una ubicación. Genera un `publicToken` aleatorio de 32 hex para su QR |
| GET | `/api/warehouse/locations/:id/qr` | — | `{ dataUrl, url }` — el QR imprimible; `url` apunta a `<FRONTEND_URL>/qr/<publicToken>` |
| GET | `/api/warehouse/locations/by-token/:token` | — | `{ id, code, label }` — resuelve una ubicación por su token (uso interno, autenticado) |
| GET | `/api/warehouse/stock` | — | Stock por producto y ubicación: `{ productId, sku, name, unit, totalStock, unassigned, locations: [{ locationId, code, label, quantity }] }`. `unassigned` puede ser negativo (no se bloquea) |
| POST | `/api/warehouse/assign` | `{ productId, toLocationId, quantity, fromLocationId? }` | Mueve/asigna cantidad a una ubicación (transacción). `400` si la ubicación de origen no tiene suficiente |

`GET /api/public/locations/:token` (**sin `requireAuth`**, fuera de `/api/warehouse`) es la ruta que consume el QR físico: devuelve `{ location: { code, label }, items: [{ productId, sku, name, unit, quantity }] }`. El `token` — no el `code`, corto y adivinable — es la única credencial.

### Dashboard

| Método | Ruta | Descripción |
|---|---|---|
| GET | `/api/dashboard/resumen` | Ventas de los últimos 6 meses, `cambioVentasPct` (variación vs. mes anterior; `null` si el mes anterior fue 0), cartera pendiente, `carteraVencida` (suma del saldo de facturas con `dueDate` pasado), facturas con saldo, OPs en curso, pedidos en producción, cotizaciones abiertas, top 5 `topClientesSaldo` |
| GET | `/api/dashboard/indicadores` | `?from=YYYY-MM-DD&to=YYYY-MM-DD` (opcional; sin params, últimos 30 días) — top 5 productos despachados, `calidad: { aprobadas, rechazadas, pctAprobacion }`, `tiempoPromedioProduccionHoras`, todo calculado sobre el rango |

### Exportaciones

| Método | Ruta | Descripción |
|---|---|---|
| GET | `/api/export/inventario` | Descarga `.xlsx` del stock actual, con estilo de marca (`services/exportExcel.ts`) |
| GET | `/api/export/pedidos` | Descarga `.xlsx` de pedidos (rol de ventas) |
| GET | `/api/export/facturas` | Descarga `.xlsx` de facturas (rol de ventas) |
| GET | `/api/export/clientes` | Descarga `.xlsx` del listado de clientes |
| GET | `/api/export/ordenes-produccion` | `.xlsx` de OPs: estación, estado, cliente, kilos producidos, merma, rollos, OP padre (Gestión de Producción) |
| GET | `/api/export/rollos` | `.xlsx` de rollos: código, OP, operario, turno, máquina, peso, merma, rollo de origen (Gestión de Producción) |
| GET | `/api/export/despachos-bodegas` | `.xlsx` de traslados entre bodegas: desde, hacia, kilos enviados/recibidos, quién registró/recibió (Gestión de Producción) |
| GET | `/api/export/materia-prima` | `.xlsx` de movimientos de materia prima (Gestión de Producción) |
| GET | `/api/export/movimientos` | `.xlsx` de movimientos de inventario de producto terminado, con el motivo de los ajustes (`ROLES.EXISTENCIAS`) |

Todas las exportaciones con fecha (todas menos inventario y clientes) aceptan `?desde=AAAA-MM-DD&hasta=AAAA-MM-DD`, en hora de Colombia y con "hasta" incluido; sin fechas exportan todo. Una fecha mal escrita o un rango al revés devuelve 400.

### Notificaciones

| Método | Ruta | Cuerpo | Descripción |
|---|---|---|---|
| GET | `/api/notifications` | — | Últimas 50 notificaciones del usuario autenticado |
| GET | `/api/notifications/unread-count` | — | `{ count }` |
| PATCH | `/api/notifications/:id/read` | — | Marca una notificación como leída. `404` si no pertenece al usuario |
| PATCH | `/api/notifications/read-all` | — | Marca todas como leídas |

No hay `POST` manual: las notificaciones solo las crea `notifyRoles()` desde otros routers (ver [06 — Backend](06-backend.md) y [08 — Reglas de negocio](08-workflow.md)).

### Cotizaciones

| Método | Ruta | Cuerpo | Descripción |
|---|---|---|---|
| GET | `/api/cotizaciones` | `?clientId=` (opcional) | Lista con cliente e ítems |
| POST | `/api/cotizaciones` | `{ clientId, validUntil?, notes?, items: [{ productId, quantity, unitPrice?, measure? }] }` | Crea cotización (`COT-00001`). Si un ítem no trae precio, toma el del catálogo |
| PATCH | `/api/cotizaciones/:id/status` | `{ status }` | Cambia estado (`borrador` / `enviada` / `aceptada` / `rechazada` / `expirada`) |
| POST | `/api/cotizaciones/:id/convertir-a-pedido` | — | Copia los ítems a un Pedido nuevo (v1). La cotización queda enlazada, sin borrar |
| GET | `/api/cotizaciones/:id/pdf` | — | Descarga un PDF (`services/pdfDocument.ts`) listo para mandar al cliente: ítems, total y validez |

### Pedidos

| Método | Ruta | Cuerpo | Descripción |
|---|---|---|---|
| GET | `/api/pedidos` | `?clientId=&status=` | Lista con la última versión vigente |
| POST | `/api/pedidos` | `{ clientId, notes?, items: [{ productId, quantity, unitPrice?, measure? }] }` | Crea pedido + versión 1 (`PED-00001`) |
| GET | `/api/pedidos/:id/versions` | — | Todas las versiones del pedido (historial completo) |
| PATCH | `/api/pedidos/:id` | `{ status, notes?, items }` | **Crea una versión nueva completa** (v+1) en vez de sobrescribir. Actualiza `currentVersion` |
| POST | `/api/pedidos/:id/duplicar` | — | Crea un pedido nuevo copiando los ítems de la última versión |
| GET | `/api/pedidos/:id/attachments` | — | Lista adjuntos |
| POST | `/api/pedidos/:id/attachments` | `multipart/form-data`: campo `file` | Sube un adjunto (disco `server/uploads/pedidos/`, máx 20 MB) |
| GET | `/api/pedidos/:id/attachments/:attachmentId/download` | — | Descarga el archivo con su nombre original |

### Facturas y pagos

| Método | Ruta | Cuerpo | Descripción |
|---|---|---|---|
| GET | `/api/facturas` | `?clientId=&status=` | Lista con cliente, ítems y pagos |
| POST | `/api/facturas` | `{ clientId, notes?, dueDate?, items }` | Crea factura suelta (`FAC-00001`). `dueDate` es opcional (fecha de vencimiento) |
| POST | `/api/facturas/desde-pedido/:pedidoId` | `{ dueDate? }` (opcional) | Factura desde la **última versión** del pedido (copia sus ítems) |
| PATCH | `/api/facturas/:id/anular` | — | Marca la factura `anulada` (acción manual) |
| GET | `/api/facturas/:id/payments` | — | Lista abonos |
| POST | `/api/facturas/:id/payments` | `{ amount, method, paidAt?, notes? }` | Registra un abono. La factura recalcula sola su estado (`emitida` / `pagada_parcial` / `pagada`) |
| GET | `/api/facturas/:id/pdf` | — | Descarga un PDF con ítems, total, pagado, saldo y vencimiento; incluye un sello "Vencida" si aplica |

```bash
curl -X POST http://localhost:4000/api/facturas/1/payments \
  -H "Authorization: Bearer <token>" -H "Content-Type: application/json" \
  -d '{"amount":50000,"method":"transferencia"}'
```

### Auditoría

| Método | Ruta | Query | Descripción |
|---|---|---|---|
| GET | `/api/audit-log` | `?tableName=&recordId=&page=&pageSize=` (paginado) | Bitácora forense de cambios en tablas críticas. Filtra por tabla y/o registro. Devuelve `{ items, total, page, pageSize }`, por fecha desc. Rol auditoría |

Los registros los escribe automáticamente la extensión de Prisma (`withAudit`) en cada `create`/`update`/`delete` sobre `Client`, `Dispatch`, `ProductionEntry` e `InventoryMovement`. Cada entrada guarda la tabla, el id del registro, la acción, el estado antes/después (JSON), el usuario y su IP/user-agent.

```bash
curl "http://localhost:4000/api/audit-log?tableName=Client&pageSize=20" \
  -H "Authorization: Bearer <token>"
```

### WhatsApp Business API (fase 2)

| Método | Ruta | Descripción |
|---|---|---|
| GET | `/webhook/whatsapp` | Handshake de verificación de Meta (`hub.mode`, `hub.verify_token`, `hub.challenge`) |
| POST | `/webhook/whatsapp` | Recibe eventos. Si llega un documento, lo descarga vía Graph API, lo parsea con `parseProductionFile` y lo registra en `import_logs` (`source = whatsapp_bot`). No crea entradas aún |

Configuración pendiente (documentada en `server/src/routes/whatsappWebhook.ts`):

1. Cuenta de WhatsApp Business API aprobada en Meta for Developers.
2. Webhook URL a `https://<tu-dominio>/webhook/whatsapp`.
3. `WHATSAPP_VERIFY_TOKEN` como Verify Token en Meta.
4. Suscríbase al campo `messages`.
5. Complete `WHATSAPP_ACCESS_TOKEN` y `WHATSAPP_PHONE_NUMBER_ID` en `server/.env`.

## Respuestas de ejemplo

### `GET /api/inventory`

```json
[
  {
    "id": 1,
    "sku": "BUL-001",
    "name": "Bulto 25kg Tipo A",
    "category": "bultos",
    "measure": "25kg",
    "unit": "unidad",
    "minStock": 50,
    "currentStock": 120,
    "reservedStock": 30,
    "availableStock": 90,
    "belowMinimum": false
  }
]
```

### `GET /api/dispatches`

```json
[
  {
    "id": 1,
    "clientId": 1,
    "client": { "id": 1, "name": "Cliente ACME", "active": true },
    "status": "en_proceso",
    "requestedDate": "2026-07-31T00:00:00.000Z",
    "dispatchedDate": null,
    "items": [
      { "id": 2, "productId": 1, "product": { "id": 1, "sku": "BUL-001", "name": "Bulto 25kg Tipo A" }, "quantityRequested": "25", "quantityDispatched": null }
    ]
  }
]
```

> El shape completo depende del `include` de cada ruta. Los decimales de Prisma se serializan como string (p. ej. en `/api/dispatches`). `stockService` los convierte a `Number()` en `/api/inventory`.

## Convenciones de implementación

- Validación con **zod** (`safeParse`). Si falla → `400` con `parsed.error.flatten()`.
- Errores de negocio → `400` con `{ error: message }` (p. ej. SKU inexistente en producción).
- Recurso no encontrado → `404`; sin permiso de rol → `403`.
- Las mutaciones multi-tabla usan `prisma.$transaction(...)`. Ver [06 — Backend](06-backend.md) y [08 — Reglas de negocio](08-workflow.md).