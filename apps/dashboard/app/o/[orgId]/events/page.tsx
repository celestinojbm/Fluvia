import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { apiBase, fetchAuditEvents } from '../../../lib/api';
import { parseAuditFilters } from '../../../lib/audit-filters';
import { AuditEventsList } from '../../../lib/audit-events-view';
import { normalizeLocale } from '../../../messages';

export const dynamic = 'force-dynamic';

/** «Ver eventos» del panel admin (F4-04b): auditoría por sesión, con cursor y filtros. */
export default async function EventsPage({
  params,
  searchParams,
}: {
  params: Promise<{ orgId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const token = (await cookies()).get('fluvia_session')?.value;
  if (!token) redirect('/login');
  const { orgId } = await params;
  const query = await searchParams;
  const one = (v: string | string[] | undefined) => (typeof v === 'string' ? v : undefined);
  const { filters, invalid } = parseAuditFilters(query);
  const { events, nextBefore, failed } =
    invalid.length > 0
      ? { events: [], nextBefore: null, failed: false }
      : await fetchAuditEvents({
          apiBase: apiBase(),
          token,
          orgId,
          before: one(query.before),
          filters,
        });
  return (
    <AuditEventsList
      events={events}
      nextBefore={nextBefore}
      orgId={orgId}
      locale={normalizeLocale(one(query.lang))}
      signOutHref="/logout"
      filters={filters}
      invalid={invalid}
      failed={failed}
    />
  );
}
