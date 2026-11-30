import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { VitePWA } from "vite-plugin-pwa";

export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    VitePWA({
      // "prompt" (no "autoUpdate"): con injectRegister false, en modo
      // autoUpdate el service worker nuevo quedaba esperando hasta cerrar
      // todas las pestañas, y los celulares con la app abierta seguían días
      // en la versión vieja. En modo prompt, main.tsx recibe onNeedRefresh y
      // activa la versión nueva él mismo (revisión 2026-11-30).
      registerType: "prompt",
      // Se registra el service worker a mano en main.tsx (con
      // virtual:pwa-register) para poder forzar la recarga apenas hay una
      // versión nueva — el script auto-inyectado por defecto no lo hacía,
      // así que alguien con una pestaña abierta desde antes de un deploy
      // se quedaba pegado en el build viejo (JS corriendo en memoria) aunque
      // el backend ya tuviera la versión nueva.
      injectRegister: false,
      includeAssets: ["logo-icon-192.png", "logo-icon-512.png", "apple-touch-icon.png"],
      manifest: {
        name: "Plásticos Superior San Judas S.A.S.",
        short_name: "Pl. Superior",
        description: "Control de inventario, producción y despachos en tiempo real",
        theme_color: "#0f172a",
        background_color: "#0f172a",
        display: "standalone",
        start_url: "/",
        icons: [
          { src: "logo-icon-192.png", sizes: "192x192", type: "image/png" },
          { src: "logo-icon-512.png", sizes: "512x512", type: "image/png" },
        ],
      },
      workbox: {
        // El dashboard de stock se sirve stale-while-revalidate para que
        // siga siendo legible con conectividad intermitente en planta;
        // las mutaciones (POST/PATCH) nunca se cachean.
        // NetworkFirst (no StaleWhileRevalidate): con señal, siempre el
        // dato fresco (después de un despacho se veía el stock de antes);
        // sin señal, la última copia guardada.
        runtimeCaching: [
          {
            urlPattern: /\/api\/inventory/,
            handler: "NetworkFirst",
            options: { cacheName: "inventory-cache", networkTimeoutSeconds: 5 },
          },
        ],
      },
    }),
  ],
  server: {
    proxy: {
      // API_PROXY_TARGET permite apuntar el front a otro API (las pruebas E2E
      // levantan el suyo en otro puerto, con su propia base de datos).
      "/api": process.env.API_PROXY_TARGET ?? "http://localhost:4000",
    },
  },
});
