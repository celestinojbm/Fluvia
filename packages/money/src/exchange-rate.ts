import { assertCurrencyCode, currencyExponent, type CurrencyCode } from './currency.js';
import { CurrencyMismatchError, InvalidExchangeRateError } from './errors.js';
import { Money } from './money.js';

/**
 * Máximo de decimales de una tasa. Coincide con `NUMERIC(24, 12)` de la BD
 * (0073): una tasa que no cabe en la columna se rechaza aquí, no se trunca allá.
 */
export const EXCHANGE_RATE_MAX_SCALE = 12;
/** Máximo de dígitos enteros de una tasa (24 − 12 de `NUMERIC(24, 12)`). */
export const EXCHANGE_RATE_MAX_INTEGER_DIGITS = 12;

const RATE_RE = /^(\d+)(?:\.(\d+))?$/;
/** Mismo formato que el `provider` del kill switch (0068): minúsculas, sin espacios. */
const SOURCE_RE = /^[a-z0-9][a-z0-9_.:-]{0,63}$/;

export interface ExchangeRateInput {
  /** Moneda de origen: `1 base = rate quote`. */
  base: string;
  /** Moneda de destino. */
  quote: string;
  /** Tasa como cadena decimal exacta en unidad MAYOR ("36.5812"). Nunca number. */
  rate: string;
  /** Origen de la tasa (p. ej. `bcv`, `bcv:fallback`). Se guarda con cada conversión. */
  source: string;
  /** Momento de vigencia que declara la fuente. */
  asOf: Date;
}

/**
 * División entera con redondeo HALF-EVEN (al par) — la regla única de redondeo
 * de la conversión de moneda (docs/product/ROADMAP-VE-CO.md, "Tasa BCV diaria").
 *
 * Funciona con signo: los empates se resuelven al par en ambos sentidos, así que
 * convertir `x` y `-x` da resultados simétricos (un reembolso convertido es el
 * negativo exacto del cobro convertido).
 */
export function divideHalfEven(numerator: bigint, denominator: bigint): bigint {
  if (denominator === 0n) {
    throw new RangeError('divideHalfEven: division by zero');
  }
  if (denominator < 0n) {
    return divideHalfEven(-numerator, -denominator);
  }
  const quotient = numerator / denominator; // trunca hacia cero
  const remainder = numerator % denominator; // mismo signo que numerator
  if (remainder === 0n) return quotient;
  const twice = (remainder < 0n ? -remainder : remainder) * 2n;
  const away = numerator < 0n ? quotient - 1n : quotient + 1n;
  if (twice > denominator) return away;
  if (twice < denominator) return quotient;
  return quotient % 2n === 0n ? quotient : away;
}

/**
 * Tasa de cambio como Value Object (issue #84, base multimoneda).
 *
 * Invariantes:
 * - La tasa es un decimal EXACTO (numerador bigint + escala), jamás float.
 * - Es estrictamente positiva y cabe en `NUMERIC(24, 12)`.
 * - `base` y `quote` son monedas soportadas y distintas.
 * - Lleva SIEMPRE su fuente y su fecha: una tasa sin procedencia no convierte
 *   dinero (RIESGOS-VE.md §2 exige registrar tasa, fuente y timestamp).
 * - Inmutable.
 *
 * Solo convierte `base → quote`. La inversa no se ofrece a propósito: invertir
 * una tasa publicada introduce un redondeo extra que nadie publicó; si se
 * necesita VES→USD, la fuente debe dar esa tasa explícitamente.
 */
export class ExchangeRate {
  private constructor(
    readonly base: CurrencyCode,
    readonly quote: CurrencyCode,
    /** Tasa escalada: rate = rateUnits / 10^scale. */
    readonly rateUnits: bigint,
    readonly scale: number,
    readonly source: string,
    readonly asOf: Date
  ) {
    Object.freeze(this);
  }

  static of(input: ExchangeRateInput): ExchangeRate {
    assertCurrencyCode(input.base);
    assertCurrencyCode(input.quote);
    if (input.base === input.quote) {
      throw new InvalidExchangeRateError(`base and quote must differ, both are ${input.base}`);
    }
    if (typeof input.rate !== 'string') {
      throw new InvalidExchangeRateError('rate must be a decimal string, never a number');
    }
    const match = RATE_RE.exec(input.rate.trim());
    if (!match) {
      throw new InvalidExchangeRateError(`cannot parse rate "${input.rate}"`);
    }
    const whole = match[1]!.replace(/^0+(?=\d)/, '');
    const frac = (match[2] ?? '').replace(/0+$/, '');
    if (whole.length > EXCHANGE_RATE_MAX_INTEGER_DIGITS) {
      throw new InvalidExchangeRateError(
        `rate "${input.rate}" exceeds ${EXCHANGE_RATE_MAX_INTEGER_DIGITS} integer digits`
      );
    }
    if (frac.length > EXCHANGE_RATE_MAX_SCALE) {
      throw new InvalidExchangeRateError(
        `rate "${input.rate}" exceeds ${EXCHANGE_RATE_MAX_SCALE} decimal places`
      );
    }
    const rateUnits = BigInt(whole + frac);
    if (rateUnits <= 0n) {
      throw new InvalidExchangeRateError('rate must be strictly positive');
    }
    if (typeof input.source !== 'string' || !SOURCE_RE.test(input.source)) {
      throw new InvalidExchangeRateError(
        `source must match ${SOURCE_RE.source}, received "${String(input.source)}"`
      );
    }
    if (!(input.asOf instanceof Date) || Number.isNaN(input.asOf.getTime())) {
      throw new InvalidExchangeRateError('asOf must be a valid Date');
    }
    return new ExchangeRate(
      input.base,
      input.quote,
      rateUnits,
      frac.length,
      input.source,
      new Date(input.asOf.getTime())
    );
  }

  /**
   * Convierte `money` (en `base`) a `quote`, con UN solo redondeo half-even en
   * la unidad menor de destino. Toda la aritmética intermedia es entera y exacta.
   */
  convert(money: Money): Money {
    if (money.currency !== this.base) {
      throw new CurrencyMismatchError(this.base, money.currency);
    }
    const shift = currencyExponent(this.quote) - currencyExponent(this.base);
    let numerator = money.amount * this.rateUnits;
    let denominator = 10n ** BigInt(this.scale);
    if (shift >= 0) {
      numerator *= 10n ** BigInt(shift);
    } else {
      denominator *= 10n ** BigInt(-shift);
    }
    return Money.of(divideHalfEven(numerator, denominator), this.quote);
  }

  /** Tasa en forma decimal canónica (sin ceros sobrantes): "36.5812". */
  toDecimalString(): string {
    const digits = this.rateUnits.toString().padStart(this.scale + 1, '0');
    if (this.scale === 0) return digits;
    return `${digits.slice(0, digits.length - this.scale)}.${digits.slice(digits.length - this.scale)}`;
  }

  equals(other: ExchangeRate): boolean {
    return (
      this.base === other.base &&
      this.quote === other.quote &&
      this.rateUnits === other.rateUnits &&
      this.scale === other.scale &&
      this.source === other.source &&
      this.asOf.getTime() === other.asOf.getTime()
    );
  }

  toJSON(): {
    base: CurrencyCode;
    quote: CurrencyCode;
    rate: string;
    source: string;
    asOf: string;
  } {
    return {
      base: this.base,
      quote: this.quote,
      rate: this.toDecimalString(),
      source: this.source,
      asOf: this.asOf.toISOString(),
    };
  }
}
