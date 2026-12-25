import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';
import { MESSAGES, normalizeLocale } from '../messages';
import { apiBase } from './api';

/**
 * F6.5D — descarga de un export CSV por el BFF. El navegador llega aquí con un
 * formulario GET sin JavaScript, así que los fallos se responden como texto
 * legible y jamás como un archivo: un CSV con un error dentro se confundiría
 * con datos.
 */

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86_400_000;

/** `YYYY-MM-DD` -> medianoche UTC, la zona en que el panel muestra las fechas. */
function parseDay(value: string): number | null {
  if (!DATE.test(value)) return null;
  // Extremos que el API no puede representar (año 0, o el día siguiente a este).
  if (value.startsWith('0000') || value === '9999-12-31') return null;
  const at = Date.parse(`${value}T00:00:00Z`);
  // El round-trip descarta fechas imposibles como 2026-02-31.
  return Number.isNaN(at) || new Date(at).toISOString().slice(0, 10) !== value ? null : at;
}

/** Rango `from`/`to` del formulario (ambos días INCLUIDOS) a filtros del API. */
export function rangeFilters(params: URLSearchParams): URLSearchParams | null {
  const out = new URLSearchParams();
  const from = params.get('from') || null;
  const to = params.get('to') || null;
  const fromAt = from === null ? null : parseDay(from);
  const toAt = to === null ? null : parseDay(to);
  if ((from !== null && fromAt === null) || (to !== null && toAt === null)) return null;
  if (fromAt !== null && toAt !== null && fromAt > toAt) return null;
  if (fromAt !== null) out.set('created_from', new Date(fromAt).toISOString());
  if (toAt !== null) out.set('created_to', new Date(toAt + DAY_MS).toISOString());
  return out;
}

function failure(status: number, message: string): NextResponse {
  return new NextResponse(message, {
    status,
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    },
  });
}

export async function proxyCsvExport(
  req: Request,
  opts: {
    orgId: string;
    /** Ruta bajo `/exports/`, ya codificada. */
    resource: string;
    filename: string;
    /** `null` = filtros inválidos. */
    filters: URLSearchParams | null;
  }
): Promise<NextResponse> {
  const t = MESSAGES[normalizeLocale(new URL(req.url).searchParams.get('lang'))];
  // Otro sitio, incluido un subdominio hermano (`same-site`, ver `csrf.ts`), no
  // puede forzar descargas ni ensuciar la auditoría con la sesión del operador.
  // `none` es una URL escrita a mano; sin cabecera, un navegador antiguo.
  const site = req.headers.get('sec-fetch-site');
  if (site !== null && site !== 'same-origin' && site !== 'none') {
    return failure(403, t.exportFailed);
  }
  if (opts.filters === null) return failure(400, t.exportBadRange);

  const token = (await cookies()).get('fluvia_session')?.value;
  if (!token) return NextResponse.redirect(new URL('/login', req.url), 303);

  const query = opts.filters.toString();
  let res: Response;
  try {
    res = await fetch(
      `${apiBase()}/v1/organizations/${encodeURIComponent(opts.orgId)}/exports/${opts.resource}${query ? `?${query}` : ''}`,
      { headers: { authorization: `Bearer ${token}` }, cache: 'no-store', redirect: 'manual' }
    );
    if (res.status === 200 && res.headers.get('content-type')?.startsWith('text/csv')) {
      return new NextResponse(
        // Bytes, no `text()`: decodificar se comería el BOM que Excel necesita.
        await res.arrayBuffer(),
        {
          status: 200,
          headers: {
            'content-type': 'text/csv; charset=utf-8',
            'content-disposition': `attachment; filename="fluvia-sandbox-${opts.filename}.csv"`,
            'cache-control': 'no-store',
            'x-content-type-options': 'nosniff',
          },
        }
      );
    }
  } catch {
    return failure(502, t.exportFailed);
  }
  if (res.status === 401) return NextResponse.redirect(new URL('/login', req.url), 303);
  // Los filtros ya se validaron aquí: el 400 restante es el tope de filas.
  if (res.status === 400) return failure(400, t.exportTooLarge);
  if (res.status === 403 || res.status === 404) return failure(res.status, t.exportFailed);
  return failure(502, t.exportFailed);
}
