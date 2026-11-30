import { describe, expect, it } from 'vitest';
import {
  CurrencyMismatchError,
  ExchangeRate,
  InvalidExchangeRateError,
  Money,
  MoneySchema,
  UnknownCurrencyError,
  divideHalfEven,
} from '../src/index.js';

const AS_OF = new Date('2026-11-27T16:00:00.000Z');

function usdVes(rate: string, source = 'bcv'): ExchangeRate {
  return ExchangeRate.of({ base: 'USD', quote: 'VES', rate, source, asOf: AS_OF });
}

describe('VES (bolívar digital) en el registro de monedas', () => {
  it('es una moneda soportada con exponente 2 (céntimos)', () => {
    expect(Money.fromDecimal('1234.56', 'VES').amount).toBe(123456n);
    expect(Money.of(5, 'VES').toDecimalString()).toBe('0.05');
    expect(MoneySchema.parse({ amount: '100', currency: 'VES' })).toEqual({
      amount: '100',
      currency: 'VES',
    });
  });

  it('no se mezcla con USD sin una tasa explícita', () => {
    expect(() => Money.of(1, 'VES').add(Money.of(1, 'USD'))).toThrow(CurrencyMismatchError);
  });

  it('rechaza el código histórico VEF', () => {
    expect(() => Money.of(1, 'VEF')).toThrow(UnknownCurrencyError);
  });
});

describe('divideHalfEven', () => {
  it.each([
    [5n, 2n, 2n], // 2.5 → 2 (par)
    [7n, 2n, 4n], // 3.5 → 4 (par)
    [-5n, 2n, -2n],
    [-7n, 2n, -4n],
    [11n, 4n, 3n], // 2.75 → 3
    [9n, 4n, 2n], // 2.25 → 2
    [-11n, 4n, -3n],
    [10n, 5n, 2n], // exacto
    [0n, 7n, 0n],
    [5n, -2n, -2n], // denominador negativo
  ])('%s / %s = %s', (n, d, expected) => {
    expect(divideHalfEven(n, d)).toBe(expected);
  });

  it('rechaza dividir por cero', () => {
    expect(() => divideHalfEven(1n, 0n)).toThrow(RangeError);
  });
});

describe('ExchangeRate.of — validación', () => {
  it('normaliza la tasa a forma canónica y conserva fuente y fecha', () => {
    const rate = usdVes('036.581200');
    expect(rate.toDecimalString()).toBe('36.5812');
    expect(rate.scale).toBe(4);
    expect(rate.toJSON()).toEqual({
      base: 'USD',
      quote: 'VES',
      rate: '36.5812',
      source: 'bcv',
      asOf: '2026-11-27T16:00:00.000Z',
    });
    expect(usdVes('40').toDecimalString()).toBe('40');
    expect(usdVes('0.000000000001').toDecimalString()).toBe('0.000000000001');
  });

  it.each(['0', '0.000', '-1', '1e3', '36,58', '', ' ', 'abc', '.5', '5.'])(
    'rechaza la tasa %j',
    (rate) => {
      expect(() => usdVes(rate)).toThrow(InvalidExchangeRateError);
    }
  );

  it('rechaza una tasa pasada como number (nunca float)', () => {
    expect(() =>
      ExchangeRate.of({
        base: 'USD',
        quote: 'VES',
        rate: 36.58 as unknown as string,
        source: 'bcv',
        asOf: AS_OF,
      })
    ).toThrow(InvalidExchangeRateError);
  });

  it('rechaza más precisión o más dígitos enteros de los que caben en NUMERIC(24,12)', () => {
    expect(() => usdVes('1.0000000000001')).toThrow(InvalidExchangeRateError);
    expect(() => usdVes('1234567890123')).toThrow(InvalidExchangeRateError);
    // Los ceros sobrantes no cuentan como precisión.
    expect(usdVes('1.1000000000000000').toDecimalString()).toBe('1.1');
    expect(usdVes('000000000000001').toDecimalString()).toBe('1');
  });

  it('exige monedas soportadas y distintas', () => {
    expect(() =>
      ExchangeRate.of({ base: 'USD', quote: 'USD', rate: '1', source: 'bcv', asOf: AS_OF })
    ).toThrow(InvalidExchangeRateError);
    expect(() =>
      ExchangeRate.of({ base: 'USD', quote: 'XXX', rate: '1', source: 'bcv', asOf: AS_OF })
    ).toThrow(UnknownCurrencyError);
  });

  it.each(['', 'BCV', 'bcv oficial', '-bcv', 'a'.repeat(65)])('rechaza la fuente %j', (source) => {
    expect(() => usdVes('36.58', source)).toThrow(InvalidExchangeRateError);
  });

  it('exige una fecha válida y no comparte la instancia del caller', () => {
    expect(() =>
      ExchangeRate.of({
        base: 'USD',
        quote: 'VES',
        rate: '1',
        source: 'bcv',
        asOf: new Date('nope'),
      })
    ).toThrow(InvalidExchangeRateError);
    const asOf = new Date(AS_OF.getTime());
    const rate = ExchangeRate.of({ base: 'USD', quote: 'VES', rate: '1', source: 'bcv', asOf });
    asOf.setFullYear(2000);
    expect(rate.asOf.toISOString()).toBe('2026-11-27T16:00:00.000Z');
    expect(Object.isFrozen(rate)).toBe(true);
  });

  it('equals compara tasa, fuente y fecha', () => {
    expect(usdVes('36.58').equals(usdVes('36.5800'))).toBe(true);
    expect(usdVes('36.58').equals(usdVes('36.58', 'bcv:fallback'))).toBe(false);
    expect(usdVes('36.58').equals(usdVes('36.59'))).toBe(false);
  });
});

describe('ExchangeRate.convert', () => {
  it('convierte USD → VES con un solo redondeo en la unidad menor de destino', () => {
    const rate = usdVes('36.5812');
    // 10.00 USD × 36.5812 = 365.812 Bs → 365.81
    expect(rate.convert(Money.fromDecimal('10.00', 'USD')).toDecimalString()).toBe('365.81');
    // 0.01 USD × 36.5812 = 0.365812 Bs → 0.37
    expect(rate.convert(Money.of(1, 'USD')).toDecimalString()).toBe('0.37');
    expect(rate.convert(Money.zero('USD')).isZero()).toBe(true);
  });

  it('resuelve los empates al par (half-even), no siempre hacia arriba', () => {
    // 0.01 USD × 36.5 = 0.365 Bs: empate entre 0.36 y 0.37 → 0.36 (par)
    expect(usdVes('36.5').convert(Money.of(1, 'USD')).amount).toBe(36n);
    // 0.01 USD × 36.7 = 0.367 → 0.37 (no es empate)
    expect(usdVes('36.7').convert(Money.of(1, 'USD')).amount).toBe(37n);
    // 0.03 USD × 36.5 = 1.095: empate entre 1.09 y 1.10 → 1.10 (par)
    expect(usdVes('36.5').convert(Money.of(3, 'USD')).amount).toBe(110n);
  });

  it('es simétrico con montos negativos (un reembolso convierte al negativo exacto)', () => {
    const rate = usdVes('36.5');
    for (const units of [1, 3, 7, 12345]) {
      const charge = rate.convert(Money.of(units, 'USD'));
      const refund = rate.convert(Money.of(-units, 'USD'));
      expect(refund.amount).toBe(-charge.amount);
    }
  });

  it('respeta exponentes distintos entre base y destino', () => {
    // 12.34 USD × 950.5 = 11729.17 CLP → 11729 (CLP exponente 0)
    const usdClp = ExchangeRate.of({
      base: 'USD',
      quote: 'CLP',
      rate: '950.5',
      source: 'test',
      asOf: AS_OF,
    });
    expect(usdClp.convert(Money.fromDecimal('12.34', 'USD')).amount).toBe(11729n);
    // 1000 CLP × 0.00105 = 1.05 USD → 105 centavos
    const clpUsd = ExchangeRate.of({
      base: 'CLP',
      quote: 'USD',
      rate: '0.00105',
      source: 'test',
      asOf: AS_OF,
    });
    expect(clpUsd.convert(Money.of(1000, 'CLP')).amount).toBe(105n);
  });

  it('no pierde precisión con montos y tasas grandes (aritmética entera)', () => {
    const rate = usdVes('123456789012.123456789012');
    const amount = Money.of(9_007_199_254_740_993n, 'USD'); // > Number.MAX_SAFE_INTEGER
    // Resultado exacto: amount × rate, redondeado half-even a la unidad menor.
    const exact = 9_007_199_254_740_993n * 123456789012123456789012n;
    expect(rate.convert(amount).amount).toBe(divideHalfEven(exact, 10n ** 12n));
  });

  it('rechaza convertir dinero que no está en la moneda base', () => {
    expect(() => usdVes('36.58').convert(Money.of(100, 'VES'))).toThrow(CurrencyMismatchError);
  });
});
