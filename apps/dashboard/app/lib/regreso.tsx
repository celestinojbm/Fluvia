'use client';

import { useEffect } from 'react';

/**
 * Al volver atrás (o recargar) la lista queda donde se dejó.
 *
 * El navegador lo hace solo, pero estas pantallas llegan en dos tiempos: primero
 * el esqueleto y luego el contenido, cuando el navegador ya dio por terminada la
 * carga con una página demasiado corta. Aquí se espera al contenido. En cuanto la
 * persona se mueve, manda ella.
 *
 * Solo guarda un número por entrada del historial, en esta pestaña.
 */
export function Regreso() {
  useEffect(() => {
    const clave = () => {
      const nav = (window as { navigation?: { currentEntry?: { key: string } } }).navigation;
      return `fl-sitio:${nav?.currentEntry?.key ?? location.pathname + location.search}`;
    };
    const guarda = () => {
      try {
        sessionStorage.setItem(clave(), String(Math.round(window.scrollY)));
      } catch {
        // Sin almacenamiento, el navegador hace lo que pueda.
      }
    };
    window.addEventListener('pagehide', guarda);
    const suelta = recupera(clave());
    return () => {
      window.removeEventListener('pagehide', guarda);
      suelta();
    };
  }, []);
  return null;
}

const GESTOS = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const;

function recupera(clave: string): () => void {
  const [entrada] = performance.getEntriesByType('navigation') as PerformanceNavigationTiming[];
  let sitio = 0;
  try {
    sitio = Number(sessionStorage.getItem(clave)) || 0;
  } catch {
    // Igual que arriba.
  }
  if (!sitio || (entrada?.type !== 'back_forward' && entrada?.type !== 'reload')) return () => {};

  const listo = () =>
    document.querySelector(':is(.px-main, .fx-main) > main:not([aria-busy="true"])');
  const ve = () => {
    suelta();
    window.scrollTo({ top: sitio, behavior: 'instant' });
  };
  const observa = new MutationObserver(() => listo() && ve());
  const plazo = setTimeout(() => suelta(), 10_000);
  const suelta = () => {
    observa.disconnect();
    clearTimeout(plazo);
    GESTOS.forEach((g) => window.removeEventListener(g, suelta));
  };
  GESTOS.forEach((g) => window.addEventListener(g, suelta, { passive: true }));
  if (listo()) ve();
  else observa.observe(document.body, { childList: true, subtree: true });
  return suelta;
}
