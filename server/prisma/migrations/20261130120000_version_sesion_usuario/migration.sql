-- Revisión de seguridad 2026-11-30: versión de sesión por usuario. Al cambiar
-- la clave, el rol o desactivar al usuario sube y sus sesiones abiertas dejan
-- de valer. Solo agrega una columna con default 0: no toca datos.
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "token_version" INTEGER NOT NULL DEFAULT 0;
