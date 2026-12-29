'use client';

import { useState } from 'react';
import { clientCall, errorMessage } from '../../../lib/client-call';

interface Tally {
  resolved: number;
  still_uncertain: number;
  failed: number;
}

export function ResolveUncertain({ orgId }: { orgId: string }) {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  return (
    <p>
      <button
        type="button"
        className="fx-btn fx-btn-primary"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          const r = await clientCall<{
            attempts: Tally;
            refunds: Tally;
          }>(`/api/orgs/${orgId}/uncertain/resolve`, { method: 'POST', body: {} });
          setBusy(false);
          if (r.kind !== 'ok') return setMsg(errorMessage(r));
          const { attempts, refunds } = r.body;
          const waiting = attempts.still_uncertain + refunds.still_uncertain;
          const failed = attempts.failed + refunds.failed;
          setMsg(
            `Consultado: ${attempts.resolved} cobro(s) y ${refunds.resolved} devolución(es) confirmados.` +
              (waiting ? ` ${waiting} sin respuesta todavía.` : '') +
              (failed ? ` ${failed} no se pudieron aplicar: avisa a soporte.` : '')
          );
          // Con fallos el aviso se queda en pantalla; sin ellos, se refresca la lista.
          if (!failed) setTimeout(() => window.location.reload(), 1200);
        }}
      >
        {busy ? 'Consultando al proveedor…' : 'Consultar al proveedor ahora'}
      </button>{' '}
      {msg ? <span role="status">{msg}</span> : null}
    </p>
  );
}
