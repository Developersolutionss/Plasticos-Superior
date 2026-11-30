import { QueryClient } from "@tanstack/react-query";
import { ApiError } from "../api/client";

/**
 * Caché de datos de la app. Un error 4xx (sin permiso, no existe, dato
 * inválido) no se reintenta: antes quedaba ~7 s cargando antes de mostrar el
 * error. Se limpia al entrar y salir (ver AuthContext) para que otra persona
 * en el mismo equipo no vea datos del usuario anterior.
 */
export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: (failureCount, error) => !(error instanceof ApiError && error.status >= 400 && error.status < 500) && failureCount < 3,
    },
  },
});
