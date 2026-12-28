import { parseArgs } from 'node:util';
import { loadConfig } from '@fluvia/config';
import { createPool } from '@fluvia/db';
import {
  DemoError,
  SandboxDemo,
  assertDemoAllowed,
  assertLoopbackDatabase,
} from './sandbox-demo.js';

/** CLI de la demo: `pnpm demo <comando>` (raíz). Guion: docs/product/sandbox-demo-guide.md */

const USAGE = `Uso: pnpm demo <comando> --org <id de la organización> [opciones]

  release                                        pasa lo pendiente del comercio a disponible
  settle-cash --amount <unidades menores>        el proveedor ingresa en caja (para payouts)
  pse --payment <id> --result succeeded|failed   el banco resuelve un pago PSE
  dispute-open --amount <unidades menores>       el banco abre una disputa
  dispute-resolve --dispute <id> --result won|lost
  settlement-report                              crea y concilia un informe

Opciones: --merchant <id> (si hay varios) · --api <url> (por defecto http://127.0.0.1:3000)`;

const UUID_RE = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function uuid(name: string, value: string | undefined): string {
  if (!value || !UUID_RE.test(value)) throw new DemoError(`--${name} debe ser un UUID\n\n${USAGE}`);
  return value;
}

function oneOf<T extends string>(value: string | undefined, allowed: readonly T[]): T {
  const found = allowed.find((a) => a === value);
  if (!found) throw new DemoError(`--result debe ser ${allowed.join(' o ')}`);
  return found;
}

function minorUnits(value: string | undefined): bigint {
  if (!value || !/^[1-9]\d{0,14}$/.test(value)) {
    throw new DemoError('--amount debe ser un entero positivo en unidades menores');
  }
  return BigInt(value);
}

function parse(argv: string[]) {
  try {
    return parseArgs({
      // `pnpm demo -- release` deja el separador: se tolera.
      args: argv[0] === '--' ? argv.slice(1) : argv,
      allowPositionals: true,
      options: {
        org: { type: 'string' },
        merchant: { type: 'string' },
        payment: { type: 'string' },
        dispute: { type: 'string' },
        result: { type: 'string' },
        amount: { type: 'string' },
        api: { type: 'string', default: 'http://127.0.0.1:3000' },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
  } catch (err) {
    throw new DemoError(`${(err as Error).message}\n\n${USAGE}`);
  }
}

async function run(
  demo: SandboxDemo,
  command: string,
  v: ReturnType<typeof parse>['values']
): Promise<string> {
  const org = uuid('org', v.org);
  const merchant = v.merchant === undefined ? undefined : uuid('merchant', v.merchant);
  switch (command) {
    case 'release': {
      const r = await demo.releaseFunds(org, merchant);
      return `Liberado ${r.released} ${r.currency}; disponible ahora: ${r.available} (unidades menores).`;
    }
    case 'settle-cash': {
      const r = await demo.settleCash(org, minorUnits(v.amount), merchant);
      return `Caja de Fluvia: ${r.cash} ${r.currency} (unidades menores). Ya puedes crear el payout.`;
    }
    case 'pse': {
      const payment = uuid('payment', v.payment);
      const { eventId } = await demo.resolvePayment(
        org,
        payment,
        oneOf(v.result, ['succeeded', 'failed'])
      );
      return `Webhook aceptado (${eventId}). El worker lo aplica en unos segundos: recarga el pago.`;
    }
    case 'dispute-open': {
      const r = await demo.openDispute(org, minorUnits(v.amount), merchant);
      return `Webhook aceptado. Recarga Disputas: aparecerá con la referencia ${r.providerRef}.`;
    }
    case 'dispute-resolve': {
      const dispute = uuid('dispute', v.dispute);
      const { eventId } = await demo.resolveDispute(org, dispute, oneOf(v.result, ['won', 'lost']));
      return `Webhook aceptado (${eventId}). El worker lo aplica en unos segundos: recarga la disputa.`;
    }
    case 'settlement-report': {
      const { reportId, summary } = await demo.settlementReport(org, merchant);
      return (
        `Informe ${reportId} conciliado: ${summary.matched} cuadran, ` +
        `${summary.missing_in_ledger} sin registro en Fluvia, ` +
        `${summary.missing_at_provider} ausentes en el proveedor, ` +
        `${summary.amount_mismatch} con importe distinto. Mira Conciliación y Casos.`
      );
    }
    default:
      throw new DemoError(`comando desconocido: "${command}"\n\n${USAGE}`);
  }
}

async function main(): Promise<void> {
  const { values, positionals } = parse(process.argv.slice(2));
  const command = positionals[0];
  if (values.help || !command) {
    console.log(USAGE);
    return;
  }
  if (positionals.length > 1) throw new DemoError(`argumento de más: "${positionals[1]}"`);
  const config = loadConfig();
  assertDemoAllowed(config.env, values.api);
  assertLoopbackDatabase(config.db.app);
  const appPool = createPool({ connectionString: config.db.app, max: 2 });
  try {
    const demo = new SandboxDemo({
      env: config.env,
      appPool,
      apiUrl: values.api,
      mockWebhookSecret: config.mockWebhookSecret,
    });
    console.log(await run(demo, command, values));
  } finally {
    await appPool.end();
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof DemoError ? `Error: ${err.message}` : err);
  process.exitCode = 1;
});
