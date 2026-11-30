/**
 * Actualización de la app (PWA) sin perder trabajo: cuando hay una versión
 * nueva se recarga sola, salvo que la pantalla avise que hay algo sin
 * guardar (rollos por confirmar, hoja de OP editada); ahí espera a que se
 * guarde y recién después recarga.
 */
const unsaved = new Set<string>();

/** Marca (o desmarca) que una pantalla tiene trabajo sin guardar. */
export function setUnsavedWork(key: string, value: boolean) {
  if (value) unsaved.add(key);
  else unsaved.delete(key);
}

export function hasUnsavedWork(): boolean {
  return unsaved.size > 0;
}

/** Corre `apply` apenas no haya trabajo sin guardar (revisa cada 15 s). */
let waiting: (() => void) | null = null;

export function whenNoUnsavedWork(apply: () => void) {
  if (!hasUnsavedWork()) return apply();
  // Si ya hay una espera en curso, solo se actualiza qué hacer al terminar.
  const alreadyWaiting = waiting !== null;
  waiting = apply;
  if (alreadyWaiting) return;
  const timer = setInterval(() => {
    if (!hasUnsavedWork() && waiting) {
      clearInterval(timer);
      const run = waiting;
      waiting = null;
      run();
    }
  }, 15_000);
}
