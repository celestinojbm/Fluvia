import { MESSAGES, type Locale } from '../messages';
import type { AuditEvent } from './api';
import { AuditFilterForm } from './audit-filter-form';
import { auditEventsHref, isUuid, type AuditFilterKey, type AuditFilters } from './audit-filters';

/**
 * Vista «ver eventos» del panel admin mínimo (F4-04b): la auditoría append-only
 * de acciones sensibles (F1-05), de solo lectura. Presentación pura (server
 * component). Paginación hacia atrás por cursor (`?before=<id>`) y filtros por
 * formulario GET (F6.5D), sin JS.
 */

function shortId(v: string | null): string {
  if (!v) return '—';
  return v.length > 12 ? `${v.slice(0, 8)}…${v.slice(-4)}` : v;
}
function when(v: string): string {
  return v ? `${v.replace('T', ' ').slice(0, 19)} UTC` : '—';
}

function riskLabel(risk: string, t: (typeof MESSAGES)[Locale]): string {
  return { low: t.sevLow, medium: t.sevMedium, high: t.sevHigh }[risk] ?? risk;
}

export function AuditEventsList({
  events,
  nextBefore,
  orgId,
  locale,
  signOutHref,
  filters = {},
  invalid = [],
  failed = false,
}: {
  events: AuditEvent[];
  nextBefore: string | null;
  orgId: string;
  locale: Locale;
  signOutHref: string;
  filters?: AuditFilters;
  /** Filtros rechazados: no se consultó nada, así que no se afirma «sin eventos». */
  invalid?: AuditFilterKey[];
  /** El API no respondió con un listado (caída, sin permiso…). */
  failed?: boolean;
}) {
  const t = MESSAGES[locale];
  const olderHref = nextBefore ? auditEventsHref(orgId, locale, filters, nextBefore) : null;
  const filtered = Object.keys(filters).length > 0;

  return (
    <main className="dash" aria-labelledby="events-title">
      <header className="dash-head">
        <div>
          <h1 id="events-title">{t.eventsTitle}</h1>
          <p className="org">
            <a href={`/o/${orgId}`}>{t.backToDashboard}</a>
          </p>
        </div>
        <a className="signout" href={signOutHref}>
          {t.signOut}
        </a>
      </header>

      <section className="card">
        <AuditFilterForm orgId={orgId} locale={locale} filters={filters} invalid={invalid} />
        {invalid.length > 0 ? null : failed ? (
          <p className="error" role="alert">
            {t.eventsLoadFailed}
          </p>
        ) : events.length === 0 ? (
          <p className="empty">{filtered ? t.eventsNoMatch : t.eventsEmpty}</p>
        ) : (
          <>
            <div
              className="table-wrap"
              tabIndex={0}
              role="group"
              aria-label="Tabla (desplazable con teclado)"
            >
              <table>
                <caption className="sr-only">{t.eventsTitle}</caption>
                <thead>
                  <tr>
                    <th scope="col">{t.colWhen}</th>
                    <th scope="col">{t.colActor}</th>
                    <th scope="col">{t.colAction}</th>
                    <th scope="col">{t.colResource}</th>
                    <th scope="col">{t.colResult}</th>
                    <th scope="col">{t.colRisk}</th>
                  </tr>
                </thead>
                <tbody>
                  {events.map((e) => (
                    <tr key={e.id}>
                      <td>{when(e.created_at)}</td>
                      <td>
                        {e.actor_type} ·{' '}
                        {e.actor_id && isUuid(e.actor_id) && e.actor_id !== filters.actor_id ? (
                          <a
                            href={auditEventsHref(orgId, locale, {
                              ...filters,
                              actor_id: e.actor_id,
                            })}
                            title={t.auditFilterByActor}
                          >
                            <code>{shortId(e.actor_id)}</code>
                          </a>
                        ) : (
                          <code>{shortId(e.actor_id)}</code>
                        )}
                      </td>
                      <td>
                        <code>{e.action}</code>
                      </td>
                      <td>
                        {e.resource_type ?? '—'}
                        {e.resource_id ? (
                          <>
                            {' '}
                            <code>{shortId(e.resource_id)}</code>
                          </>
                        ) : null}
                      </td>
                      <td>
                        <span className={`badge result-${e.result}`}>
                          {e.result === 'success' ? t.resultSuccess : t.resultFailure}
                        </span>
                      </td>
                      <td>
                        <span className={`badge risk-${e.risk_level}`}>
                          {riskLabel(e.risk_level, t)}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {olderHref && (
              <p className="pager">
                <a className="filter" href={olderHref}>
                  {t.olderEvents}
                </a>
              </p>
            )}
          </>
        )}
      </section>
      <p className="notice">{t.sandboxNotice}</p>
    </main>
  );
}
