import { describe, expect, it } from 'vitest';
import { Money } from '@fluvia/money';
import {
  InstallmentPlanInvalidTermsError,
  MAX_INSTALLMENT_COUNT,
  MAX_INSTALLMENT_INTERVAL_DAYS,
  buildInstallmentSchedule,
} from '../src/index.js';

/**
 * #93 — calendario de un plan de cuotas (función pura, sin BD).
 *
 * Lo que se prueba: el monto del CONTRATO se reparte sin perder ni crear una
 * unidad menor, cada cuota queda en la moneda del contrato, y las fechas son
 * de calendario (sin zona horaria ni aritmética de Date local).
 */

const usd = (minor: number) => Money.of(minor, 'USD');

const base = {
  contractAmount: usd(10_000),
  installmentCount: 3,
  firstDueDate: '2027-01-15',
  intervalDays: 14,
};

const amounts = (schedule: ReturnType<typeof buildInstallmentSchedule>) =>
  schedule.map((s) => s.contractAmount.amount);

describe('reparto del monto del contrato', () => {
  it('splits by largest remainder: the first installments take the leftover minor unit', () => {
    const schedule = buildInstallmentSchedule(base);
    expect(amounts(schedule)).toEqual([3334n, 3333n, 3333n]);
    expect(schedule.map((s) => s.sequence)).toEqual([1, 2, 3]);
  });

  it('every installment is denominated in the CONTRACT currency', () => {
    for (const s of buildInstallmentSchedule(base)) {
      expect(s.contractAmount.currency).toBe('USD');
    }
  });

  it('never loses or creates a minor unit, for any amount and count', () => {
    const totals = [1n, 7n, 59n, 60n, 61n, 999n, 10_000n, 1_234_567n, 99_999_999_999n];
    for (const total of totals) {
      for (let count = 1; count <= MAX_INSTALLMENT_COUNT; count++) {
        if (total < BigInt(count)) continue; // demasiado pequeño: se prueba aparte
        const shares = amounts(
          buildInstallmentSchedule({
            ...base,
            contractAmount: Money.of(total, 'USD'),
            installmentCount: count,
          })
        );
        expect(shares).toHaveLength(count);
        expect(shares.reduce((a, b) => a + b, 0n)).toBe(total);
        const sorted = [...shares].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
        // Mayor residuo: ninguna cuota difiere de otra en más de una unidad menor.
        expect(sorted[count - 1]! - sorted[0]!).toBeLessThanOrEqual(1n);
        expect(sorted[0]!).toBeGreaterThan(0n);
      }
    }
  });

  it('respects the exponent of the contract currency (no decimals in CLP)', () => {
    const schedule = buildInstallmentSchedule({
      ...base,
      contractAmount: Money.of(100, 'CLP'),
    });
    expect(amounts(schedule)).toEqual([34n, 33n, 33n]);
    expect(schedule[0]!.contractAmount.toDecimalString()).toBe('34');
  });

  it('a single installment is the whole contract amount', () => {
    const schedule = buildInstallmentSchedule({ ...base, installmentCount: 1 });
    expect(amounts(schedule)).toEqual([10_000n]);
    expect(schedule[0]!.dueDate).toBe('2027-01-15');
  });

  it('rejects an amount too small to give every installment at least one minor unit', () => {
    expect(() =>
      buildInstallmentSchedule({ ...base, contractAmount: usd(2), installmentCount: 3 })
    ).toThrow(InstallmentPlanInvalidTermsError);
    expect(() =>
      buildInstallmentSchedule({ ...base, contractAmount: usd(3), installmentCount: 3 })
    ).not.toThrow();
  });

  it('rejects a zero or negative contract amount', () => {
    for (const minor of [0, -1, -10_000]) {
      expect(() => buildInstallmentSchedule({ ...base, contractAmount: usd(minor) })).toThrow(
        InstallmentPlanInvalidTermsError
      );
    }
  });
});

describe('vencimientos', () => {
  it('spaces due dates by intervalDays, as calendar dates', () => {
    const schedule = buildInstallmentSchedule({ ...base, installmentCount: 4 });
    expect(schedule.map((s) => s.dueDate)).toEqual([
      '2027-01-15',
      '2027-01-29',
      '2027-02-12',
      '2027-02-26',
    ]);
  });

  it('crosses month ends, leap days and years correctly', () => {
    const leap = buildInstallmentSchedule({
      ...base,
      firstDueDate: '2028-02-15',
      installmentCount: 3,
      intervalDays: 14,
    });
    expect(leap.map((s) => s.dueDate)).toEqual(['2028-02-15', '2028-02-29', '2028-03-14']);

    const yearEnd = buildInstallmentSchedule({
      ...base,
      firstDueDate: '2026-12-28',
      installmentCount: 2,
      intervalDays: 30,
    });
    expect(yearEnd.map((s) => s.dueDate)).toEqual(['2026-12-28', '2027-01-27']);
  });

  it('due dates are strictly increasing (what the engine requires at commit)', () => {
    const schedule = buildInstallmentSchedule({
      ...base,
      installmentCount: MAX_INSTALLMENT_COUNT,
      contractAmount: usd(1_000_000),
      intervalDays: 1,
    });
    for (let i = 1; i < schedule.length; i++) {
      expect(schedule[i]!.dueDate > schedule[i - 1]!.dueDate).toBe(true);
    }
  });

  it('rejects dates that are malformed or do not exist in the calendar', () => {
    const bad = ['2027-02-30', '2027-13-01', '2027-00-10', '2027-1-5', '15/01/2027', '', ' '];
    for (const firstDueDate of bad) {
      expect(
        () => buildInstallmentSchedule({ ...base, firstDueDate }),
        `firstDueDate "${firstDueDate}"`
      ).toThrow(InstallmentPlanInvalidTermsError);
    }
    // 2027 no es bisiesto; 2028 sí.
    expect(() => buildInstallmentSchedule({ ...base, firstDueDate: '2027-02-29' })).toThrow(
      InstallmentPlanInvalidTermsError
    );
    expect(() => buildInstallmentSchedule({ ...base, firstDueDate: '2028-02-29' })).not.toThrow();
  });

  it('rejects a non-string date coming from an untyped caller', () => {
    const untyped = { ...base, firstDueDate: new Date('2027-01-15') as unknown as string };
    expect(() => buildInstallmentSchedule(untyped)).toThrow(InstallmentPlanInvalidTermsError);
  });

  it('rejects a schedule that would run past the year 9999', () => {
    expect(() =>
      buildInstallmentSchedule({
        ...base,
        firstDueDate: '9999-12-01',
        installmentCount: 3,
        intervalDays: 30,
      })
    ).toThrow(InstallmentPlanInvalidTermsError);
  });
});

describe('cotas técnicas', () => {
  it('installmentCount must be an integer between 1 and the cap', () => {
    for (const installmentCount of [0, -1, 1.5, Number.NaN, MAX_INSTALLMENT_COUNT + 1]) {
      expect(
        () => buildInstallmentSchedule({ ...base, installmentCount }),
        `installmentCount ${installmentCount}`
      ).toThrow(InstallmentPlanInvalidTermsError);
    }
    expect(
      buildInstallmentSchedule({
        ...base,
        contractAmount: usd(1_000_000),
        installmentCount: MAX_INSTALLMENT_COUNT,
      })
    ).toHaveLength(MAX_INSTALLMENT_COUNT);
  });

  it('intervalDays must be an integer between 1 and the cap', () => {
    for (const intervalDays of [0, -7, 0.5, Number.NaN, MAX_INSTALLMENT_INTERVAL_DAYS + 1]) {
      expect(
        () => buildInstallmentSchedule({ ...base, intervalDays }),
        `intervalDays ${intervalDays}`
      ).toThrow(InstallmentPlanInvalidTermsError);
    }
    expect(() =>
      buildInstallmentSchedule({ ...base, intervalDays: MAX_INSTALLMENT_INTERVAL_DAYS })
    ).not.toThrow();
  });
});
