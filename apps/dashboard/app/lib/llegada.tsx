'use client';

import { useEffect } from 'react';
import { usePathname } from 'next/navigation';

const PIEZAS =
  '.pb-sec-head, .pb-rail li, .pb-cols > *, .pb-grid > *, .pb-guides > *, .pb-steps > li, .pb-facts > *';

/**
 * Presentación pública: lo que está por debajo de la pantalla llega UNA vez,
 * cuando se alcanza, y las piezas de una misma fila una tras otra. Lo que ya se
 * ve al abrir no se toca, y si algo falla o se imprime, todo está a la vista.
 */
export function Llegada() {
  const ruta = usePathname();
  useEffect(() => {
    if (!('IntersectionObserver' in window) || !Element.prototype.animate) return;
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const piezas = [...document.querySelectorAll<HTMLElement>('#pb-main :is(' + PIEZAS + ')')];
    const marchas = new Map<Element, Animation>();
    for (const el of piezas) {
      if (el.getBoundingClientRect().top < window.innerHeight) continue;
      const m = el.animate(
        [
          { opacity: 0, transform: 'translateY(36px)' },
          { opacity: 1, offset: 0.4 },
          { opacity: 1, transform: 'none' },
        ],
        { duration: 620, easing: 'cubic-bezier(0.2, 1.25, 0.4, 1)', fill: 'backwards' }
      );
      m.pause();
      marchas.set(el, m);
    }
    const io = new IntersectionObserver(
      (vistas) => {
        const entran = vistas.filter((v) => v.isIntersecting).map((v) => v.target);
        entran.forEach((el, i) => {
          io.unobserve(el);
          const m = marchas.get(el);
          marchas.delete(el);
          if (!m) return;
          m.effect?.updateTiming({ delay: Math.min(i, 5) * 60 });
          m.play();
        });
      },
      { rootMargin: '0px 0px -6% 0px' }
    );
    for (const el of marchas.keys()) io.observe(el);
    const enseña = () => {
      io.disconnect();
      marchas.forEach((m) => m.cancel());
      marchas.clear();
    };
    window.addEventListener('beforeprint', enseña);
    return () => {
      window.removeEventListener('beforeprint', enseña);
      enseña();
    };
  }, [ruta]);
  return null;
}
