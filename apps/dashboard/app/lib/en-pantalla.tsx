'use client';

import Link, { useLinkStatus } from 'next/link';
import type { ComponentProps } from 'react';

/**
 * Opción que cambia lo que muestra la propia pantalla (cuenta, periodo, moneda,
 * categoría). Es un enlace normal —se comparte, se abre aparte y funciona sin
 * JavaScript—, pero no recarga: lo anterior sigue a la vista hasta que llega lo
 * nuevo y los importes ruedan de un valor al otro (lib/cifra.tsx).
 *
 * Sin precarga: son lecturas con sesión y no se piden hasta que se pulsa.
 */
export function EnPantalla({ children, ...p }: Omit<ComponentProps<typeof Link>, 'prefetch'>) {
  return (
    <Link {...p} prefetch={false} scroll={false}>
      {children}
      <Espera />
    </Link>
  );
}

/** Marca la opción pulsada mientras llega la respuesta (se ve solo si tarda; ver movimiento.css). */
function Espera() {
  const { pending } = useLinkStatus();
  return pending ? <span className="fl-espera" aria-hidden="true" /> : null;
}
