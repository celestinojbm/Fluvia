import { describe, expect, it } from 'vitest';
import { csvCell, majorUnits, toCsv } from '../src/csv.js';

/** F6.5D — serialización CSV: RFC 4180, inyección de fórmulas y dinero exacto. */

describe('csvCell', () => {
  it.each([
    ['simple', 'simple'],
    ['con,coma', '"con,coma"'],
    ['con "comillas"', '"con ""comillas"""'],
    ['dos\nlíneas', '"dos\nlíneas"'],
    ['', ''],
  ])('escapes %j', (input, expected) => {
    expect(csvCell(input)).toBe(expected);
  });

  it('null is an empty cell', () => {
    expect(csvCell(null)).toBe('');
  });

  it.each(['=1+1', '+1+1', '-1+1', '@SUM(A1)', '\t=1', '\r=1', '  =1', '\n=1'])(
    'neutralizes the formula %j',
    (input) => {
      expect(csvCell(input).replace(/^"/, '').startsWith("'")).toBe(true);
    }
  );

  it('neutralizes AND quotes a formula that carries separators', () => {
    expect(csvCell('=HYPERLINK("http://x.test","a")')).toBe(
      `"'=HYPERLINK(""http://x.test"",""a"")"`
    );
  });

  it.each(['-10.25', '-5', '0', '10.25'])('leaves the number %s untouched', (n) => {
    expect(csvCell(n)).toBe(n);
  });
});

describe('toCsv', () => {
  const columns = [
    { header: 'a', value: (r: { a: string; b: string | null }) => r.a },
    { header: 'b', value: (r: { a: string; b: string | null }) => r.b },
  ];
  it('writes BOM, header and CRLF on every line', () => {
    expect(toCsv(columns, [{ a: 'ñ', b: null }])).toBe('\uFEFFa,b\r\nñ,\r\n');
  });
  it('without rows it still carries the header', () => {
    expect(toCsv(columns, [])).toBe('\uFEFFa,b\r\n');
  });
});

describe('majorUnits', () => {
  it.each([
    ['1025', 'USD', '10.25'],
    ['5', 'USD', '0.05'],
    ['90000', 'COP', '900.00'],
    ['1025', 'CLP', '1025'],
    // Por encima de Number.MAX_SAFE_INTEGER: `Number()` lo redondearía.
    ['9007199254740993', 'USD', '90071992547409.93'],
  ])('%s %s -> %s', (minor, currency, expected) => {
    expect(majorUnits(minor, currency)).toBe(expected);
  });
  it('does not guess the exponent of an unknown currency', () => {
    expect(majorUnits('1025', 'XXX')).toBeNull();
  });
  it('null stays null', () => {
    expect(majorUnits(null, 'USD')).toBeNull();
  });
});
