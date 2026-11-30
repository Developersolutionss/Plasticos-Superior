import { createContext, ReactNode, useContext, useState } from "react";
import { queryClient } from "../lib/queryClient";

/** Borra lo guardado del usuario anterior (caché de datos y del service worker). */
function clearUserData() {
  queryClient.clear();
  try {
    if (typeof caches !== "undefined") void caches.delete("inventory-cache");
  } catch {
    // Sin Cache API: nada que borrar.
  }
}

export type UserRole =
  | "super_admin"
  | "admin"
  | "gerente_produccion"
  | "planeacion"
  | "ventas_pedidos"
  | "operario_extrusion"
  | "operario_impresion"
  | "operario_sellado"
  | "operario_precorte"
  | "operario_embobinado"
  | "calidad"
  | "almacen_despachos"
  | "auditor";

interface AuthUser {
  id: number;
  name: string;
  role: UserRole;
  email: string;
  twoFactorEnabled?: boolean;
}

interface AuthContextValue {
  user: AuthUser | null;
  login: (token: string, user: AuthUser) => void;
  logout: () => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<AuthUser | null>(() => {
    // Si lo guardado se corrompió, se pide entrar de nuevo en vez de dejar la app en blanco.
    try {
      const raw = localStorage.getItem("user");
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  });

  function login(token: string, user: AuthUser) {
    clearUserData();
    localStorage.setItem("token", token);
    localStorage.setItem("user", JSON.stringify(user));
    setUser(user);
  }

  function logout() {
    clearUserData();
    localStorage.removeItem("token");
    localStorage.removeItem("user");
    setUser(null);
  }

  return <AuthContext.Provider value={{ user, login, logout }}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth debe usarse dentro de AuthProvider");
  return ctx;
}
