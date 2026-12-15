import { parseArgs } from 'node:util';
import { loadConfig } from '@fluvia/config';
import { createPool } from '@fluvia/db';
import {
  CustomerChargePolicyAdmin,
  type CustomerChargeDecisionDto,
  type CustomerChargeKind,
  type CustomerChargePolicy,
} from './customer-charges.js';

/**
 * CLI de la política de cargos al cliente (issue #95).
 * Runbook: `docs/ops/runbooks/customer-charges.md`.
 * Plano de PLATAFORMA: corre con el pool ADMIN; cada decisión exige razón y
 * queda auditada (`platform.operation`, riesgo alto). Encender exige la
 * referencia del dictamen de Legal.
 *
 *   pnpm --filter @fluvia/payments-core run customer-charges -- show --country VE
 *   pnpm --filter @fluvia/payments-core run customer-charges -- history --country VE --limit 20
 *   pnpm --filter @fluvia/payments-core run customer-charges -- enable \
 *     --country VE --kind late_fee --bps 100 --legal-opinion "BNPL-07/2027-01" \
 *     --actor <uuid-operador> --reason "Dictamen BNPL-07 autoriza mora de 1 %"
 *   pnpm --filter @fluvia/payments-core run customer-charges -- disable \
 *     --country VE --kind late_fee --actor <uuid-operador> --reason "Dictamen revocado"
 */

const USAGE = `uso: customer-charges <show|history|enable|disable> [opciones]
  show     --country <ISO2>
  history  [--country <ISO2>] [--limit N]
  enable   --country <ISO2> --kind late_fee|interest|customer_fee --bps <1..10000> --legal-opinion <ref> --actor <uuid> --reason <por qué>
  disable  --country <ISO2> --kind late_fee|interest|customer_fee [--legal-opinion <ref>] --actor <uuid> --reason <por qué>`;

// `pnpm run customer-charges -- enable …` reenvía el `--` literal.
const argv = process.argv.slice(2);
if (argv[0] === '--') argv.shift();

const { positionals, values } = parseArgs({
  args: argv,
  allowPositionals: true,
  options: {
    country: { type: 'string' },
    kind: { type: 'string' },
    bps: { type: 'string' },
    'legal-opinion': { type: 'string' },
    actor: { type: 'string' },
    reason: { type: 'string' },
    limit: { type: 'string' },
  },
});

const command = positionals[0];
if (!command || !['show', 'history', 'enable', 'disable'].includes(command)) {
  console.error(USAGE);
  process.exit(2);
}

const showPolicy = (p: CustomerChargePolicy): string =>
  [
    `${p.country} ${p.kind}`,
    p.enabled ? `ENABLED ${p.rateBps} bps` : 'DISABLED',
    p.legalOpinionRef ? `dictamen: ${p.legalOpinionRef}` : 'sin dictamen',
    p.decidedAt
      ? `decided ${p.decidedAt} by ${p.decidedBy ?? '?'}`
      : 'por defecto (nunca decidido)',
  ].join(' | ');

const showDecision = (d: CustomerChargeDecisionDto): string =>
  [
    d.id,
    `${d.country} ${d.kind}`,
    d.enabled ? `ENABLED ${d.rateBps} bps` : 'DISABLED',
    d.legalOpinionRef ? `dictamen: ${d.legalOpinionRef}` : 'sin dictamen',
    `${d.decidedAt} by ${d.decidedBy}`,
    `reason: ${d.reason}`,
  ].join(' | ');

const config = loadConfig();
const pool = createPool({ connectionString: config.db.admin });
const admin = new CustomerChargePolicyAdmin(pool);

try {
  if (command === 'show') {
    for (const p of await admin.current(values.country ?? '')) console.log(showPolicy(p));
  } else if (command === 'history') {
    const rows = await admin.history({
      country: values.country,
      limit: values.limit ? Number(values.limit) : 50,
    });
    if (rows.length === 0) console.log('No decisions recorded: every customer charge is disabled.');
    for (const d of rows) console.log(showDecision(d));
  } else if (command === 'enable') {
    const res = await admin.enable({
      country: values.country ?? '',
      kind: (values.kind ?? '') as CustomerChargeKind,
      rateBps: values.bps === undefined ? Number.NaN : Number(values.bps),
      legalOpinionRef: values['legal-opinion'] ?? '',
      actorId: values.actor ?? '',
      reason: values.reason ?? '',
    });
    console.log(`${res.changed ? 'ENABLED' : 'UNCHANGED'}: ${showPolicy(res.policy)}`);
  } else {
    const res = await admin.disable({
      country: values.country ?? '',
      kind: (values.kind ?? '') as CustomerChargeKind,
      legalOpinionRef: values['legal-opinion'],
      actorId: values.actor ?? '',
      reason: values.reason ?? '',
    });
    console.log(`${res.changed ? 'DISABLED' : 'UNCHANGED'}: ${showPolicy(res.policy)}`);
  }
} catch (err) {
  console.error(err instanceof Error ? `${err.name}: ${err.message}` : String(err));
  process.exitCode = 1;
} finally {
  await pool.end();
}
