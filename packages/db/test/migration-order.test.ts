import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { defaultMigrationsDir } from '../src/migrate.js';

/**
 * Riesgo de ORDEN de migraciones (PR #122 frente a #114, #115 y #116).
 *
 * El runner (`src/migrate.ts`) aplica todo archivo que no esté en
 * `schema_migrations`, en orden de nombre, sin mirar si ya se aplicó uno de
 * número MAYOR. Si una PR con `0074` se fusiona y se despliega antes que las
 * que reclaman `0071`–`0073`, en esa BD el orden real es 0074 → 0071 → 0072 →
 * 0073, mientras que una BD nueva (la de CI) aplica 0071 → … → 0074.
 *
 * Eso solo es inocuo si las migraciones CONMUTAN. El caso que rompe es que dos
 * archivos definan el MISMO objeto: en CI gana el de número mayor y en la BD
 * desplegada gana el último aplicado. Ejemplo concreto: 0074 redefine
 * `fluvia_merchant_state_guard()` para quitar la decisión por nombre de login;
 * si una `0071`–`0073` fusionada después también la redefiniera, la BD de
 * producción volvería a la versión vulnerable y CI seguiría en verde.
 *
 * Este candado estático lo detecta en el árbol fusionado, sea cual sea el
 * orden de merge: toda función o trigger que defina más de una migración tiene
 * que estar en REVIEWED_REDEFINITIONS con la lista exacta de archivos. Una
 * redefinición nueva rompe el build hasta que alguien comprueba que su número
 * es MAYOR que la última migración de `main` y la registra aquí.
 */

/**
 * Redefiniciones revisadas. Clave: objeto; valor: archivos que lo crean,
 * reemplazan o borran, en orden. Todas son de una migración posterior que
 * reemplaza a una anterior ya fusionada (expand-and-contract), no dos ramas
 * paralelas.
 */
const REVIEWED_REDEFINITIONS: Record<string, string[]> = {
  'function authenticate_api_key': [
    '0002_enable_rls.sql',
    '0003_identity_tenancy.sql',
    '0005_api_key_scopes.sql',
    '0016_api_key_hmac.sql',
    '0044_api_key_pepper_rotation.sql',
  ],
  'function fluvia_assert_dev_role_creation': ['0002_enable_rls.sql', '0019_outgoing_webhooks.sql'],
  'function ledger_projection_drift': [
    '0011_projection_drift.sql',
    '0039_projection_drift_numeric.sql',
  ],
  // 0074 quita el bloque `session_user IN (…)`; la regla de columnas
  // protegidas pasa al trigger INVOKER `merchants_protected_columns_guard`.
  'function fluvia_merchant_state_guard': [
    '0069_merchant_state_block_and_freeze.sql',
    '0074_merchant_protected_columns_by_privilege.sql',
  ],
  // 0075 añade `tax_id` (el RIF de #115) a las columnas protegidas. Compara por
  // nombre sobre jsonb, así que da el mismo resultado se aplique antes o
  // después de 0072.
  'function fluvia_merchant_protected_columns_guard': [
    '0074_merchant_protected_columns_by_privilege.sql',
    '0075_merchant_tax_id_protected_by_privilege.sql',
  ],
  // 0047 añade a la venta de cobro único (#58) la regla de no liberarla sin un
  // hecho verificado; es la rebanada siguiente de la misma pila.
  'function fluvia_payment_intent_link_derive': [
    '0046_pos_sale_single_charge.sql',
    '0047_pos_sale_release_guard.sql',
  ],
  'function fluvia_payment_link_policy_immutable': [
    '0046_pos_sale_single_charge.sql',
    '0047_pos_sale_release_guard.sql',
  ],
  // 0080 separa los cobros en otra moneda; 0082 compara con la liquidación
  // pactada. 0082 se escribió sobre 0080 y las dos llegaron juntas a `main` (#144).
  'function sweep_settlement_reports': [
    '0028_reconciliation_sweep.sql',
    '0080_reconciliation_currency_mismatch.sql',
    '0082_reconciliation_agreed_settlement.sql',
    '0086_provider_conflicts.sql',
  ],
  // 0086 suma lo disputado al cupo que ya no se puede devolver.
  'function fluvia_refund_live_reservation_guard': [
    '0048_refund_live_reservation_guard.sql',
    '0086_provider_conflicts.sql',
  ],
  'function materialize_reconciliation_case': [
    '0029_operational_cases.sql',
    '0080_reconciliation_currency_mismatch.sql',
  ],
  // 0085 reemplaza las cuatro con la misma firma, sobre la única definición de
  // cada una: devoluciones en la cuenta, sesiones con cobro en curso y cobros
  // asíncronos sin webhook.
  'function fluvia_dining_bill_check': ['0060_dining_bills.sql', '0085_collection_guards.sql'],
  'function sweep_checkout_sessions': ['0024_checkout_sweep.sql', '0085_collection_guards.sql'],
  'function sweep_payment_attempts': ['0018_attempts_watchdog.sql', '0085_collection_guards.sql'],
  'function list_tenants_with_uncertain_payments': [
    '0053_program_maintenance.sql',
    '0085_collection_guards.sql',
  ],
};

const IDENT = '(?:[a-z_][a-z0-9_]*\\.)?([a-z_][a-z0-9_]*)';
const PATTERNS: { kind: string; re: RegExp; withTable?: boolean }[] = [
  {
    kind: 'function',
    re: new RegExp(`\\bcreate\\s+(?:or\\s+replace\\s+)?function\\s+${IDENT}`, 'g'),
  },
  { kind: 'function', re: new RegExp(`\\bdrop\\s+function\\s+(?:if\\s+exists\\s+)?${IDENT}`, 'g') },
  { kind: 'function', re: new RegExp(`\\balter\\s+function\\s+${IDENT}`, 'g') },
  {
    kind: 'trigger',
    re: new RegExp(
      `\\bcreate\\s+(?:or\\s+replace\\s+)?(?:constraint\\s+)?trigger\\s+${IDENT}[\\s\\S]*?\\bon\\s+${IDENT}`,
      'g'
    ),
    withTable: true,
  },
  {
    kind: 'trigger',
    re: new RegExp(`\\bdrop\\s+trigger\\s+(?:if\\s+exists\\s+)?${IDENT}\\s+on\\s+${IDENT}`, 'g'),
    withTable: true,
  },
];

function stripComments(sql: string): string {
  return sql.replace(/--[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
}

function migrationFiles(): string[] {
  return readdirSync(defaultMigrationsDir)
    .filter((f) => f.endsWith('.sql'))
    .sort();
}

/** objeto → archivos que lo definen, reemplazan o borran (orden de nombre). */
function definitionsByObject(): Map<string, string[]> {
  const byObject = new Map<string, string[]>();
  for (const file of migrationFiles()) {
    const sql = stripComments(readFileSync(join(defaultMigrationsDir, file), 'utf8')).toLowerCase();
    const seen = new Set<string>();
    for (const { kind, re, withTable } of PATTERNS) {
      for (const m of sql.matchAll(re)) {
        seen.add(withTable ? `${kind} ${m[1]} on ${m[2]}` : `${kind} ${m[1]}`);
      }
    }
    for (const key of seen) byObject.set(key, [...(byObject.get(key) ?? []), file]);
  }
  return byObject;
}

describe('orden de migraciones: redefiniciones (riesgo de aplicar fuera de orden)', () => {
  it('ninguna función ni trigger se define en dos migraciones sin revisión explícita', () => {
    const unexpected: string[] = [];
    for (const [object, files] of definitionsByObject()) {
      if (files.length < 2) continue;
      const reviewed = REVIEWED_REDEFINITIONS[object];
      if (!reviewed || reviewed.join() !== files.join()) {
        unexpected.push(`${object}: ${files.join(', ')}`);
      }
    }
    expect(
      unexpected,
      'Una migración redefine un objeto que ya define otra. Si se fusiona después de una de ' +
        'número mayor, la BD desplegada queda distinta de la de CI. Numérala por encima de la ' +
        'última migración de main y regístrala en REVIEWED_REDEFINITIONS.'
    ).toEqual([]);
  });

  it('la lista revisada no tiene entradas muertas', () => {
    const actual = definitionsByObject();
    const stale = Object.entries(REVIEWED_REDEFINITIONS)
      .filter(([object, files]) => actual.get(object)?.join() !== files.join())
      .map(([object]) => object);
    expect(stale).toEqual([]);
  });

  it('el parser ve los objetos de 0074 y 0075 (el candado no es ciego)', () => {
    const actual = definitionsByObject();
    expect(actual.get('function fluvia_merchant_protected_columns_guard')).toEqual([
      '0074_merchant_protected_columns_by_privilege.sql',
      '0075_merchant_tax_id_protected_by_privilege.sql',
    ]);
    expect(actual.get('trigger merchants_protected_columns_guard on merchants')).toEqual([
      '0074_merchant_protected_columns_by_privilege.sql',
    ]);
    expect(actual.get('trigger merchants_state_guard on merchants')).toEqual([
      '0069_merchant_state_block_and_freeze.sql',
    ]);
  });

  it('0075 no redefine el guard del RIF de 0072 (#115): depender de su orden reabriría el hueco', () => {
    const actual = definitionsByObject();
    const taxIdGuard = actual.get('function fluvia_merchant_tax_id_guard') ?? [];
    expect(taxIdGuard).not.toContain('0075_merchant_tax_id_protected_by_privilege.sql');
  });
});
