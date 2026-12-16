import { describe, expect, it } from 'vitest';
import {
  isVeBankCode,
  matchPagoMovilReport,
  normalizeVeMobilePhone,
  parsePagoMovilReport,
  veToday,
  type PagoMovilReport,
  type PagoMovilStatementLine,
} from '../src/index.js';

/**
 * Pago Móvil (#85, primera rebanada, sandbox): validación del reporte del
 * pagador y casado contra el extracto. Puro: sin BD ni red.
 */

// 2026-12-16 15:00 UTC = 11:00 en Caracas.
const NOW = new Date('2026-12-16T15:00:00Z');

const validInput = {
  payerPhone: '0414-123.45.67',
  payerBankCode: '0134',
  reference: '00123456',
  amountMinor: '150000',
  paidOn: '2026-12-16',
};

function parseOk(input: unknown): PagoMovilReport {
  const result = parsePagoMovilReport(input, { now: NOW });
  if (!result.ok) throw new Error(`expected ok, got ${JSON.stringify(result.errors)}`);
  return result.report;
}

describe('normalizeVeMobilePhone', () => {
  it.each([
    ['04141234567', '04141234567'],
    ['0414-123.45.67', '04141234567'],
    ['(0424) 123 45 67', '04241234567'],
    ['+58 412 1234567', '04121234567'],
    ['584161234567', '04161234567'],
    ['00584261234567', '04261234567'],
    ['4141234567', '04141234567'],
  ])('%s → %s', (raw, expected) => {
    expect(normalizeVeMobilePhone(raw)).toBe(expected);
  });

  it.each([
    '02121234567', // fijo de Caracas: no hace Pago Móvil
    '04151234567', // prefijo móvil inexistente
    '0414123456', // un dígito de menos
    '041412345678', // un dígito de más
    '+57 300 1234567', // Colombia
    '0414abc4567',
    '',
  ])('rechaza %s', (raw) => {
    expect(normalizeVeMobilePhone(raw)).toBeNull();
  });
});

describe('isVeBankCode', () => {
  it.each(['0102', '0134', '0191'])('acepta %s', (code) => {
    expect(isVeBankCode(code)).toBe(true);
  });
  it.each(['134', '01345', '0234', 'O134', ''])('rechaza %s', (code) => {
    expect(isVeBankCode(code)).toBe(false);
  });
});

describe('veToday', () => {
  it('usa UTC-4: a las 02:00 UTC todavía es el día anterior en Caracas', () => {
    expect(veToday(new Date('2026-12-17T02:00:00Z'))).toBe('2026-12-16');
    expect(veToday(new Date('2026-12-17T04:00:00Z'))).toBe('2026-12-17');
  });
});

describe('parsePagoMovilReport', () => {
  it('normaliza un reporte válido', () => {
    expect(parseOk(validInput)).toEqual({
      payerPhone: '04141234567',
      payerBankCode: '0134',
      reference: '00123456',
      amountMinor: 150000n,
      paidOn: '2026-12-16',
    });
  });

  it('acepta el monto como bigint o number entero y la referencia con espacios/guiones', () => {
    expect(parseOk({ ...validInput, amountMinor: 150000n }).amountMinor).toBe(150000n);
    expect(parseOk({ ...validInput, amountMinor: 150000 }).amountMinor).toBe(150000n);
    expect(parseOk({ ...validInput, reference: ' 0012-3456 ' }).reference).toBe('00123456');
  });

  it('reúne todos los errores de una vez', () => {
    const result = parsePagoMovilReport({}, { now: NOW });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors).toEqual([
      { field: 'payerPhone', code: 'required' },
      { field: 'payerBankCode', code: 'required' },
      { field: 'reference', code: 'required' },
      { field: 'amountMinor', code: 'required' },
      { field: 'paidOn', code: 'required' },
    ]);
  });

  it('no revienta con entradas que no son objeto', () => {
    for (const input of [null, undefined, 'x', 42]) {
      const result = parsePagoMovilReport(input, { now: NOW });
      expect(result.ok).toBe(false);
    }
  });

  it.each([
    [{ payerPhone: '02121234567' }, 'payerPhone', 'unknown_mobile_prefix'],
    [{ payerPhone: 'mi número' }, 'payerPhone', 'invalid_format'],
    [{ payerBankCode: '134' }, 'payerBankCode', 'invalid_format'],
    [{ reference: '123' }, 'reference', 'invalid_format'],
    [{ reference: '1'.repeat(21) }, 'reference', 'invalid_format'],
    [{ reference: 'ABC123' }, 'reference', 'invalid_format'],
    [{ amountMinor: '0' }, 'amountMinor', 'not_positive'],
    [{ amountMinor: '-100' }, 'amountMinor', 'not_positive'],
    [{ amountMinor: '1500.50' }, 'amountMinor', 'invalid_format'],
    [{ amountMinor: 1500.5 }, 'amountMinor', 'invalid_format'],
    [{ amountMinor: '1' + '0'.repeat(16) }, 'amountMinor', 'too_large'],
    [{ paidOn: '16/12/2026' }, 'paidOn', 'invalid_date'],
    [{ paidOn: '2026-02-30' }, 'paidOn', 'invalid_date'],
    [{ paidOn: '2026-12-17' }, 'paidOn', 'date_in_future'],
  ])('%o → %s:%s', (patch, field, code) => {
    const result = parsePagoMovilReport({ ...validInput, ...patch }, { now: NOW });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors).toEqual([{ field, code }]);
  });

  it('la fecha futura se mide en hora de Venezuela, no en UTC', () => {
    // 2026-12-17 01:00 UTC = 2026-12-16 21:00 en Caracas: el 17 aún es futuro.
    const lateNight = new Date('2026-12-17T01:00:00Z');
    const result = parsePagoMovilReport(
      { ...validInput, paidOn: '2026-12-17' },
      { now: lateNight }
    );
    expect(result.ok).toBe(false);
  });
});

describe('matchPagoMovilReport', () => {
  const report = parseOk({ ...validInput, reference: '3456' });

  const line = (patch: Partial<PagoMovilStatementLine> = {}): PagoMovilStatementLine => ({
    id: 'line_1',
    reference: '000000123456',
    amountMinor: 150000n,
    valueDate: '2026-12-16',
    payerPhone: '+58 414 1234567',
    payerBankCode: '0134',
    matchedTo: null,
    ...patch,
  });

  it('casa por sufijo de referencia, teléfono, banco, fecha y monto exacto', () => {
    const result = matchPagoMovilReport(report, [line(), line({ id: 'other', reference: '999' })]);
    expect(result).toEqual({ outcome: 'matched', line: line() });
  });

  it('casa aunque el extracto no traiga teléfono ni banco de origen', () => {
    const result = matchPagoMovilReport(report, [
      line({ payerPhone: null, payerBankCode: undefined }),
    ]);
    expect(result.outcome).toBe('matched');
  });

  it('tolera un día de diferencia por defecto y no dos', () => {
    expect(matchPagoMovilReport(report, [line({ valueDate: '2026-12-15' })]).outcome).toBe(
      'matched'
    );
    expect(matchPagoMovilReport(report, [line({ valueDate: '2026-12-14' })]).outcome).toBe(
      'not_found'
    );
    expect(
      matchPagoMovilReport(report, [line({ valueDate: '2026-12-15' })], { maxDayDistance: 0 })
        .outcome
    ).toBe('not_found');
  });

  it('descarta líneas de otro teléfono, otro banco o fecha inválida', () => {
    expect(matchPagoMovilReport(report, [line({ payerPhone: '04241234567' })]).outcome).toBe(
      'not_found'
    );
    expect(matchPagoMovilReport(report, [line({ payerBankCode: '0105' })]).outcome).toBe(
      'not_found'
    );
    expect(matchPagoMovilReport(report, [line({ valueDate: 'ayer' })]).outcome).toBe('not_found');
  });

  it('la referencia reportada debe ser sufijo, no un fragmento intermedio', () => {
    expect(matchPagoMovilReport(report, [line({ reference: '345600' })]).outcome).toBe('not_found');
  });

  it('con dos candidatos devuelve ambiguous y no elige ninguno', () => {
    const a = line({ id: 'a', reference: '11113456' });
    const b = line({ id: 'b', reference: '22223456' });
    expect(matchPagoMovilReport(report, [a, b])).toEqual({ outcome: 'ambiguous', lines: [a, b] });
  });

  it('una línea ya conciliada no se vuelve a aplicar', () => {
    const used = line({ matchedTo: 'installment_1' });
    expect(matchPagoMovilReport(report, [used])).toEqual({
      outcome: 'already_matched',
      line: used,
    });
  });

  it('un monto distinto va a revisión con ambos valores, nunca a matched', () => {
    const short = line({ amountMinor: 149999n });
    expect(matchPagoMovilReport(report, [short])).toEqual({
      outcome: 'amount_mismatch',
      line: short,
      reportedMinor: 150000n,
      receivedMinor: 149999n,
    });
    expect(matchPagoMovilReport(report, [line({ amountMinor: 150001n })]).outcome).toBe(
      'amount_mismatch'
    );
  });

  it('rechaza una ventana de días inválida', () => {
    expect(() => matchPagoMovilReport(report, [], { maxDayDistance: -1 })).toThrow(RangeError);
    expect(() => matchPagoMovilReport(report, [], { maxDayDistance: 0.5 })).toThrow(RangeError);
  });

  it('sin líneas devuelve not_found', () => {
    expect(matchPagoMovilReport(report, [])).toEqual({ outcome: 'not_found' });
  });
});
