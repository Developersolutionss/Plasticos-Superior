import React from "react";
import ReactDOM from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import { QueryClientProvider } from "@tanstack/react-query";
import { registerSW } from "virtual:pwa-register";
import App from "./App";
import { AuthProvider } from "./auth/AuthContext";
import { ShortcutsProvider } from "./components/useShortcuts";
import { ConfirmProvider } from "./components/ConfirmDialog";
import { ThemeProvider } from "./theme/ThemeContext";
import "./index.css";
import { queryClient } from "./lib/queryClient";
import { whenNoUnsavedWork } from "./lib/appUpdate";

// Apenas hay una build nueva en el servidor, se recarga sola en vez de
// dejar a alguien pegado en la versión vieja hasta que cierre la pestaña
// (ver vite.config.ts). Es una herramienta interna de pocos usuarios, no
// vale la pena un prompt de "hay una versión nueva, ¿actualizar?".
// Si alguien tiene rollos por confirmar o una hoja editada, espera a que
// los guarde (ver lib/appUpdate.ts).
const updateSW = registerSW({
  onNeedRefresh() {
    whenNoUnsavedWork(() => updateSW(true));
  },
  // Además de al abrir la app: cada 30 min y cada vez que vuelve a primer
  // plano (el celular de planta puede quedar días con la app abierta).
  onRegisteredSW(_url, registration) {
    if (!registration) return;
    const check = () => registration.update().catch(() => {});
    setInterval(check, 30 * 60_000);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") check();
    });
  },
});

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <QueryClientProvider client={queryClient}>
      <AuthProvider>
        <ThemeProvider>
          <ConfirmProvider>
            <ShortcutsProvider>
              <BrowserRouter>
                <App />
              </BrowserRouter>
            </ShortcutsProvider>
          </ConfirmProvider>
        </ThemeProvider>
      </AuthProvider>
    </QueryClientProvider>
  </React.StrictMode>
);
