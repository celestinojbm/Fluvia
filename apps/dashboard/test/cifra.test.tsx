import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Cifra, columnas } from '../app/lib/cifra';

/** jsdom no trae Web Animations: se simula lo justo para ver qué se anima. */
function conAnimaciones(reducido = false) {
  const fin: Array<() => void> = [];
  const animate = vi.fn(() => ({ finished: new Promise<void>((ok) => fin.push(ok)) }));
  Object.assign(Element.prototype, { animate });
  vi.stubGlobal('matchMedia', () => ({ matches: reducido }));
  return {
    animate,
    termina: async () => {
      fin.forEach((f) => f());
      await Promise.resolve();
      await new Promise((r) => setTimeout(r));
    },
  };
}
afterEach(() => {
  delete (Element.prototype as { animate?: unknown }).animate;
  vi.unstubAllGlobals();
});

describe('columnas: qué cifras cambian, contadas desde la derecha', () => {
  it('compara unidades con unidades aunque el importe gane una cifra', () => {
    expect(columnas('Bs 99,00', 'Bs 100,00')).toEqual([
      { ahora: 'B', antes: null },
      { ahora: 's', antes: null },
      { ahora: ' ', antes: null },
      { ahora: '1', antes: '' },
      { ahora: '0', antes: '9' },
      { ahora: '0', antes: '9' },
      { ahora: ',', antes: null },
      { ahora: '0', antes: null },
      { ahora: '0', antes: null },
    ]);
  });
  it('si cambia la moneda pasa el importe entero: mezclar columnas daría una cifra que no existe', () => {
    expect(columnas('Bs 15.000,00', 'US$ 0,00')).toEqual([
      { ahora: 'US$ 0,00', antes: 'Bs 15.000,00' },
    ]);
    expect(columnas('$ 0,00 COP', '$ 0,00 MXN')).toHaveLength(1);
    expect(columnas('$ 5,00', '-$ 5,00')).toHaveLength(1);
  });
  it('solo marca lo que cambia', () => {
    expect(columnas('$12.50', '$13.50')).toEqual([
      { ahora: '$', antes: null },
      { ahora: '1', antes: null },
      { ahora: '3', antes: '2' },
      { ahora: '.', antes: null },
      { ahora: '5', antes: null },
      { ahora: '0', antes: null },
    ]);
  });
});

describe('Cifra', () => {
  it('el texto es siempre el importe nuevo, también mientras rueda', async () => {
    const { animate, termina } = conAnimaciones();
    const { container, rerender, getByText } = render(<Cifra>$12.50</Cifra>);
    expect(animate).not.toHaveBeenCalled();
    rerender(<Cifra>$13.50</Cifra>);
    expect(getByText('$13.50')).toBeInTheDocument();
    expect(animate).toHaveBeenCalledTimes(2); // la cifra que sale y la que entra, nada más
    const rueda = container.querySelector('.fl-cifra-rueda')!;
    expect(rueda).toHaveAttribute('aria-hidden', 'true');
    await termina();
    expect(rueda.childElementCount).toBe(0);
    expect(container.textContent).toBe('$13.50');
  });

  it('con movimiento reducido cambia sin animar', () => {
    const { animate } = conAnimaciones(true);
    const { container, rerender } = render(<Cifra>$12.50</Cifra>);
    rerender(<Cifra>$99.00</Cifra>);
    expect(animate).not.toHaveBeenCalled();
    expect(container.textContent).toBe('$99.00');
  });

  it('un cambio seguido de otro no deja restos del primero', async () => {
    const { termina } = conAnimaciones();
    const { container, rerender } = render(<Cifra>$1.00</Cifra>);
    rerender(<Cifra>$2.00</Cifra>);
    rerender(<Cifra>$3.00</Cifra>);
    expect(container.querySelectorAll('.fl-cifra-rueda > *')).toHaveLength(5);
    await termina();
    expect(container.textContent).toBe('$3.00');
  });

  it('es la misma pieza en el panel y en el checkout', () => {
    const lee = (f: string) => readFileSync(resolve(__dirname, '..', f), 'utf8');
    expect(lee('../checkout/app/lib/cifra.tsx')).toBe(lee('app/lib/cifra.tsx'));
  });
});
