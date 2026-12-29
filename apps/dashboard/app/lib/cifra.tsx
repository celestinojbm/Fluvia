'use client';

import { useLayoutEffect, useRef } from 'react';

/**
 * Importe que cambia en la propia pantalla (total de la venta, cantidad,
 * moneda de visualización): ruedan solo las cifras que cambian, hacia arriba
 * si el importe sube y hacia abajo si baja.
 *
 * El importe es SIEMPRE un único texto con el valor nuevo: se copia, se busca y
 * se lee entero en cualquier momento. Lo que rueda es un dibujo aparte
 * (aria-hidden) que desaparece al terminar. Con movimiento reducido no se
 * dibuja. Los importes ocultos («Ocultar importes») siguen ocultos: el dibujo
 * hereda el color del texto.
 *
 * Copia idéntica en apps/checkout/app/lib (lo comprueba test/cifra.test.tsx).
 */
export function Cifra({ children: texto }: { children: string }) {
  const caja = useRef<HTMLSpanElement>(null);
  const rueda = useRef<HTMLSpanElement>(null);
  const previo = useRef(texto);

  useLayoutEffect(() => {
    const antes = previo.current;
    previo.current = texto;
    if (antes !== texto && caja.current && rueda.current) {
      rodar(caja.current, rueda.current, antes, texto);
    }
  }, [texto]);

  return (
    <span ref={caja} className="fl-cifra">
      <span className="fl-cifra-texto">{texto}</span>
      <span ref={rueda} className="fl-cifra-rueda" aria-hidden="true" />
    </span>
  );
}

/** «Bs 1.234,50» → «Bs », «1.234,50» y lo que siga a la última cifra. */
const partes = (t: string) => /^(\D*)(.*?)(\D*)$/s.exec(t)!.slice(1) as [string, string, string];

/**
 * Compara contando desde la derecha: unidades con unidades aunque el importe
 * gane una cifra. Si cambia la moneda o el signo, el importe pasa entero: por
 * columnas se mezclarían dos cantidades y se leería una que no existe.
 */
export function columnas(antes: string, ahora: string): { ahora: string; antes: string | null }[] {
  const [ini, num, fin] = partes(ahora);
  const [iniA, numA, finA] = partes(antes);
  if (ini !== iniA || fin !== finA) return [{ ahora, antes }];
  const quieto = (t: string) => [...t].map((c) => ({ ahora: c, antes: null }));
  return [
    ...quieto(ini),
    ...[...num].map((c, i) => {
      const viejo = numA[numA.length - (num.length - i)] ?? '';
      return { ahora: c, antes: viejo === c ? null : viejo };
    }),
    ...quieto(fin),
  ];
}

const numero = (t: string) => BigInt(t.replace(/\D/g, '') || '0');

function rodar(caja: HTMLElement, rueda: HTMLElement, antes: string, ahora: string) {
  if (!rueda.animate || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const pieza = (texto: string, clase: string) => {
    const el = document.createElement('span');
    el.className = clase;
    el.textContent = texto;
    return el;
  };
  const marchas: Promise<unknown>[] = [];
  const cols = columnas(antes, ahora);
  const entero = cols.length === 1 && ahora.length > 1;
  // Entre monedas no hay «más» ni «menos»: siempre pasa hacia arriba.
  const sentido = entero || numero(ahora) >= numero(antes) ? 1 : -1;
  const dibujo = cols.map((c, i) => {
    if (c.antes === null) return pieza(c.ahora, 'fl-cifra-col');
    const col = pieza('', entero ? 'fl-cifra-col fl-cifra-entera' : 'fl-cifra-col');
    const entra = pieza(c.ahora, 'fl-cifra-entra');
    const sale = pieza(c.antes, 'fl-cifra-sale');
    col.append(entra, sale);
    const paso = {
      duration: 420,
      delay: Math.min(cols.length - 1 - i, 8) * 18,
      easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
      fill: 'both' as const,
    };
    const fuera = `translateY(${sentido * 100}%)`;
    marchas.push(
      entra.animate([{ transform: fuera }, { transform: 'none' }], paso).finished,
      sale.animate([{ transform: 'none' }, { transform: `translateY(${sentido * -100}%)` }], paso)
        .finished
    );
    return col;
  });
  rueda.replaceChildren(...dibujo);
  caja.dataset.rueda = '';
  void Promise.allSettled(marchas).then(() => {
    if (rueda.firstChild !== dibujo[0]) return; // ya rueda un importe más nuevo
    rueda.replaceChildren();
    delete caja.dataset.rueda;
  });
}
