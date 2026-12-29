import { describe, expect, it } from 'vitest';
import {
  formatVeBankAccount,
  maskVeBankAccount,
  parseVeBankAccount,
  type VeBankAccount,
} from '../src/index.js';

/**
 * Cuentas de INSTITUCIONES, publicadas por ellas para recibir pagos (nunca de
 * particulares). Son la evidencia de la regla: los dígitos de control los puso
 * el banco, no nuestro código. Se conserva la agrupación original.
 */
const PUBLISHED = [
  ['BBN Radio (Banco de Venezuela)', '0102 0140 3000 0022 3706'],
  ['UCV, Secretaría (Banco de Venezuela)', '0102-0491-71000-938567-4'],
  ['UCV, equivalencias (Banco de Venezuela)', '0102 -0132-2800-0101-4888'],
  ['UBA (Banco de Venezuela)', '0102-0358-90-0000675037'],
  ['UNIMET (Mercantil)', '0105 0077 09 1077235054'],
  ['Universidad de Oriente (Banesco)', '0134-0563-8256-3103-0906'],
  ['UNICA (Banesco)', '0134-0593-0859-3300-2502'],
  ['UBA (BFC)', '0151-0042-70-1001334073'],
  ['UBA (BFC) 2', '0151-0042-71-1001334243'],
  ['UBA (BNC)', '0191-0080-45-2180183141'],
  ['UBA (BNC) 2', '0191-0080-46-2380011760'],
] as const;

const VALID = '01020140300000223706';

function parsed(raw: string): VeBankAccount {
  const result = parseVeBankAccount(raw);
  if (!result.ok) throw new Error(`se esperaba válida: ${result.code}`);
  return result.account;
}

describe('parseVeBankAccount', () => {
  it.each(PUBLISHED)('acepta la cuenta publicada de %s', (_name, raw) => {
    expect(parsed(raw).number).toBe(raw.replace(/[^0-9]/g, ''));
  });

  it('separa banco, oficina y cuenta', () => {
    expect(parsed('0102-0140-30-0000223706')).toEqual({
      number: VALID,
      bankCode: '0102',
      branchCode: '0140',
      accountNumber: '0000223706',
    });
  });

  it('es idempotente sobre la forma canónica y sobre la formateada', () => {
    const account = parsed(VALID);
    expect(parsed(account.number)).toEqual(account);
    expect(parsed(formatVeBankAccount(account))).toEqual(account);
  });

  it('admite puntos, saltos y espacios duros al pegar', () => {
    expect(parsed('  0102.0140\u00a030\n0000223706\t').number).toBe(VALID);
  });

  it.each([
    ['undefined', undefined, 'required'],
    ['null', null, 'required'],
    ['vacía', '', 'required'],
    ['solo espacios', '   ', 'required'],
    ['number (ya perdió precisión)', Number(VALID), 'invalid_format'],
    ['letras', '0102O140300000223706', 'invalid_format'],
    ['dígitos de ancho completo', '０1020140300000223706', 'invalid_format'],
    ['prefijo de IBAN', 'VE0102014030000022370', 'invalid_format'],
    ['signo inicial', '-01020140300000223706', 'invalid_format'],
    ['19 dígitos', VALID.slice(1), 'invalid_length'],
    ['21 dígitos', `${VALID}0`, 'invalid_length'],
    ['teléfono de Pago Móvil', '0414-1234567', 'invalid_length'],
    ['banco fuera de 01xx', '02020140300000223706', 'invalid_bank_code'],
    ['primer dígito de control', '01020140400000223706', 'invalid_check_digits'],
    ['segundo dígito de control', '01020140310000223706', 'invalid_check_digits'],
    ['dos dígitos de la cuenta permutados', '01020140300000227306', 'invalid_check_digits'],
  ])('rechaza %s', (_name, raw, code) => {
    expect(parseVeBankAccount(raw)).toEqual({ ok: false, code });
  });

  it('los casos especiales no son los del CCC español (10 → 0, 11 → 1)', () => {
    // BBN: el 2.º control sale 10. UCV: el 2.º control sale 11.
    expect(parseVeBankAccount('01020140310000223706').ok).toBe(false);
    expect(parseVeBankAccount('01020491700009385674').ok).toBe(false);
  });

  it('responde rápido ante una entrada larga con separadores', () => {
    const started = performance.now();
    expect(parseVeBankAccount(`0${' -.'.repeat(50_000)}x`).ok).toBe(false);
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

describe('presentación', () => {
  it('formatea en 4-4-2-10', () => {
    expect(formatVeBankAccount(parsed(VALID))).toBe('0102-0140-30-0000223706');
  });

  it('enmascara: solo banco y últimos 4', () => {
    expect(maskVeBankAccount(parsed(VALID))).toBe('0102••••3706');
  });
});
