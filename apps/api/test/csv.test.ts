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

  // Excel con configuración regional española separa por `;`: ahí las comillas de
  // la celda quedan a mitad de campo, no protegen, y el resto abre celda o fila.
  it.each([
    ['pago;=1+1', `"pago;'=1+1"`],
    ['pago; "=1+1', `"pago; ""'=1+1"`],
    ['pago\t@SUM(A1)', `"pago\t'@SUM(A1)"`],
    ['pago\r\n+1+1', `"pago\r\n'+1+1"`],
    ['=1;-1+1', `"'=1;'-1+1"`],
  ])('neutralizes a formula after an embedded separator: %j', (input, expected) => {
    expect(csvCell(input)).toBe(expected);
  });

  // El export serializa miles de celdas de un tercero en el hilo de la API: el
  // coste debe ser lineal. Con retroceso cuadrático esto tarda minutos.
  it.each([' ', '"', '\n', ';'])('stays linear on a long run of %j', (char) => {
    const started = performance.now();
    csvCell(`x${char.repeat(200_000)}y`);
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it('neutralizes full-width operators', () => {
    expect(csvCell('＝1+1')).toBe("'＝1+1");
  });

  it.each(['ref-ok', 'a=b', 'ana@example.com', '2026-03-10T00:00:00.000Z'])(
    'leaves the ordinary text %s untouched',
    (text) => {
      expect(csvCell(text)).toBe(text);
    }
  );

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
