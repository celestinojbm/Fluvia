import { CURRENCIES, CURRENCY_CODES, Money } from '@fluvia/money';
import { describe, expect, it } from 'vitest';
import { currencyExponent, formatAmount } from '../app/messages';

// Intl separa símbolo y número con NBSP; se normaliza para comparar legible.
const fmt = (minor: number, currency: string, locale: 'es' | 'en') =>
  formatAmount(minor, currency, locale).replace(/\u00a0/g, ' ');

describe('formatAmount — misma escala que el motor (@fluvia/money)', () => {
  it('COP usa exponente 2: las unidades menores son centavos', () => {
    expect(currencyExponent('COP')).toBe(2);
    expect(fmt(1000, 'COP', 'es')).toBe('$ 10,00');
    expect(fmt(50_000, 'COP', 'es')).toBe('$ 500,00');
    expect(fmt(4_000_000, 'COP', 'es')).toBe('$ 40.000,00');
    expect(fmt(1, 'COP', 'es')).toBe('$ 0,01');
    expect(fmt(1_234_567, 'COP', 'en')).toBe('COP 12,345.67');
  });

  it('muestra lo mismo que Money.toDecimalString del motor para COP', () => {
    for (const minor of [0, 1, 99, 1000, 50_000, 1_234_567]) {
      const engine = Money.of(minor, 'COP').toDecimalString(); // "12345.67"
      const [whole, frac] = engine.split('.');
      const esCO = `$ ${Number(whole).toLocaleString('es-CO')},${frac}`;
      expect(fmt(minor, 'COP', 'es')).toBe(esCO);
    }
  });

  it('CLP y JPY siguen sin decimales; USD con 2', () => {
    expect(fmt(1500, 'CLP', 'es')).toBe('CLP 1.500');
    expect(fmt(15, 'JPY', 'en')).toBe('¥15');
    expect(fmt(1999, 'USD', 'en')).toBe('$19.99');
  });

  it('moneda fuera de la tabla → exponente 2 (comportamiento previo)', () => {
    expect(currencyExponent('VES')).toBe(2);
    expect(currencyExponent('XXX')).toBe(2);
  });

  it('paridad: cada moneda del motor tiene el mismo exponente en la UI', () => {
    for (const code of CURRENCY_CODES) {
      expect({ code, exponent: currencyExponent(code) }).toEqual({
        code,
        exponent: CURRENCIES[code].exponent,
      });
    }
  });
});
