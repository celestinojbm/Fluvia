/**
 * Cuenta bancaria venezolana de 20 dígitos (Código Cuenta Cliente) — parte de
 * transferencias de #85, SOLO SANDBOX.
 *
 * Pieza pura: valida y normaliza el número. No toca la BD ni la red, no mueve
 * dinero y no dice si la cuenta existe ni de quién es.
 *
 *     0102 0140 30 0000223706
 *     │    │    ││ └ cuenta (10)
 *     │    │    │└── 2.º dígito de control: oficina + cuenta
 *     │    │    └─── 1.er dígito de control: banco + oficina
 *     │    └──────── oficina (4)
 *     └───────────── banco (4)
 *
 * Los dígitos de control son módulo 11 con pesos 2..7 de derecha a izquierda.
 * OJO: la estructura es la del CCC español, pero los dos casos especiales van AL
 * REVÉS (aquí 10 → 0 y 11 → 1; en España 10 → 1 y 11 → 0). Copiar un validador
 * español rechaza cuentas venezolanas buenas.
 *
 * No localizamos el texto oficial de la regla: está contrastada con cuentas
 * publicadas por instituciones (ver el test), no con la norma.
 */

export type VeBankAccountErrorCode =
  | 'required'
  /** Hay algo que no es dígito ni separador (espacio, guion, punto). */
  | 'invalid_format'
  /** No son 20 dígitos: falta o sobra alguno. */
  | 'invalid_length'
  /** El código de banco no es `01xx`. */
  | 'invalid_bank_code'
  /** 20 dígitos bien formados, pero el control no cuadra: número mal copiado. */
  | 'invalid_check_digits';

export interface VeBankAccount {
  /** Forma canónica: 20 dígitos sin separadores. Es la que se guarda y compara. */
  readonly number: string;
  readonly bankCode: string;
  readonly branchCode: string;
  readonly accountNumber: string;
}

export type ParseVeBankAccountResult =
  | { readonly ok: true; readonly account: VeBankAccount }
  | { readonly ok: false; readonly code: VeBankAccountErrorCode };

/** Dígito de control de una serie de dígitos ASCII. */
function checkDigit(digits: string): number {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    const weight = 2 + (i % 6);
    sum += Number(digits[digits.length - 1 - i]) * weight;
  }
  const result = 11 - (sum % 11);
  if (result === 10) return 0;
  if (result === 11) return 1;
  return result;
}

/**
 * Valida una cuenta tal como la escribe o pega una persona. Los separadores se
 * admiten en cualquier posición entre dígitos porque cada banco agrupa distinto.
 *
 * Recibe `unknown` a propósito: 20 dígitos no caben en un `number` de JS, así
 * que un número JSON ya llegó redondeado y se rechaza en vez de convertirlo.
 *
 * El control detecta errores de copia, no todos: como 10 y 11 se pliegan sobre
 * 0 y 1, algún error de un dígito puede pasar. Nunca es prueba de titularidad.
 */
export function parseVeBankAccount(raw: unknown): ParseVeBankAccountResult {
  if (raw === undefined || raw === null) return { ok: false, code: 'required' };
  if (typeof raw !== 'string') return { ok: false, code: 'invalid_format' };
  const trimmed = raw.trim();
  if (trimmed === '') return { ok: false, code: 'required' };
  if (!/^[0-9](?:[\s.-]*[0-9])*$/.test(trimmed)) return { ok: false, code: 'invalid_format' };

  const number = trimmed.replace(/[\s.-]/g, '');
  if (number.length !== 20) return { ok: false, code: 'invalid_length' };

  const bankCode = number.slice(0, 4);
  const branchCode = number.slice(4, 8);
  const accountNumber = number.slice(10);
  if (!bankCode.startsWith('01')) return { ok: false, code: 'invalid_bank_code' };

  const expected = `${checkDigit(bankCode + branchCode)}${checkDigit(branchCode + accountNumber)}`;
  if (number.slice(8, 10) !== expected) return { ok: false, code: 'invalid_check_digits' };

  return { ok: true, account: { number, bankCode, branchCode, accountNumber } };
}

/** Para mostrar a su titular: `0102-0140-30-0000223706`. */
export function formatVeBankAccount(account: VeBankAccount): string {
  const { number } = account;
  return `${number.slice(0, 4)}-${number.slice(4, 8)}-${number.slice(8, 10)}-${number.slice(10)}`;
}

/** Para logs, soporte y listados: solo banco y últimos 4 (`0102••••3706`). */
export function maskVeBankAccount(account: VeBankAccount): string {
  return `${account.bankCode}••••${account.number.slice(-4)}`;
}
