import { CURRENCIES, CURRENCY_CODES, Money } from '@fluvia/money';
import { describe, expect, it } from 'vitest';

import { CURRENCY_EXPONENTS, currencyExponent, formatAmount } from '../app/messages';

/**
 * Paridad UI ↔ motor: el UI formatea `amount` (unidades menores) con el MISMO
 * exponente que `@fluvia/money` usa para contabilizarlo. Si alguien cambia un
 * exponente en un lado y no en el otro, esto falla (antes COP era 0 en el UI y
 * 2 en el motor: el UI mostraba 100× el monto real).
 */
describe('exponentes de moneda: UI = motor', () => {
  it('la tabla del UI es exactamente CURRENCIES de @fluvia/money', () => {
    const engine = Object.fromEntries(CURRENCY_CODES.map((c) => [c, CURRENCIES[c].exponent]));
    expect(CURRENCY_EXPONENTS).toEqual(engine);
  });

  it.each(CURRENCY_CODES)('%s: el monto mostrado = Money.toDecimalString() del motor', (code) => {
    const minor = 123_456;
    const shown = formatAmount(minor, code, 'en').replace(/[^0-9.]/g, '');
    expect(shown).toBe(Money.of(minor, code).toDecimalString());
  });
});

describe('formatAmount — COP con 2 decimales como el motor', () => {
  it('es: 100000 centavos COP = $ 1.000,00', () => {
    expect(formatAmount(100_000, 'COP', 'es')).toMatch(/^\$\s1\.000,00$/);
  });

  it('en: 9000 centavos COP = COP 90.00', () => {
    expect(formatAmount(9_000, 'COP', 'en')).toMatch(/^COP\s90\.00$/);
  });

  it('COP conserva los centavos (no redondea a pesos)', () => {
    expect(formatAmount(150_050, 'COP', 'es')).toMatch(/1\.500,50$/);
  });

  it('CLP/JPY siguen sin decimales (exponente 0)', () => {
    expect(currencyExponent('CLP')).toBe(0);
    expect(formatAmount(9_000, 'CLP', 'es')).toMatch(/9\.000$/);
    expect(formatAmount(9_000, 'JPY', 'en')).toBe('¥9,000');
  });

  it('moneda desconocida → 2 decimales', () => {
    expect(currencyExponent('XYZ')).toBe(2);
  });
});
