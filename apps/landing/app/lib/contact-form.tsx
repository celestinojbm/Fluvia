'use client';

import { ArrowRight } from 'lucide-react';
import { useId, useState, type FormEvent } from 'react';
import StarBorder from '@/components/reactbits/StarBorder';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';

type Status = 'idle' | 'sending' | 'saved' | 'invalid' | 'error';

export function ContactForm() {
  const id = useId();
  const honey = useId();
  const [status, setStatus] = useState<Status>('idle');
  const [notice, setNotice] = useState<string | null>(null);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    setStatus('sending');
    setNotice(null);
    try {
      const response = await fetch('/api/contacto', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          email: String(data.get('email') ?? ''),
          website: String(data.get('website') ?? ''),
        }),
      });
      const payload: unknown = await response.json().catch(() => null);
      const record =
        payload && typeof payload === 'object'
          ? (payload as { status?: unknown; message?: unknown })
          : null;
      const message = typeof record?.message === 'string' ? record.message : null;
      const kind =
        record?.status === 'saved' ? 'saved' : record?.status === 'invalid' ? 'invalid' : 'error';
      if (kind === 'saved') form.reset();
      setStatus(kind);
      setNotice(
        message ??
          (kind === 'saved'
            ? 'Listo. Guardamos tu correo.'
            : kind === 'invalid'
              ? 'Revisa el correo e inténtalo de nuevo.'
              : 'No pudimos guardar tu correo. Inténtalo de nuevo.')
      );
    } catch {
      setStatus('error');
      setNotice('No pudimos guardar tu correo. Inténtalo de nuevo.');
    }
  }

  return (
    <form onSubmit={onSubmit} className="grid gap-4" noValidate>
      <div className="grid gap-2">
        <Label htmlFor={id}>Tu correo</Label>
        <Input
          id={id}
          name="email"
          type="email"
          autoComplete="email"
          inputMode="email"
          required
          placeholder="tu@comercio.com"
          aria-describedby={`${id}-help`}
          disabled={status === 'sending'}
        />
      </div>
      <div className="absolute -left-[9999px] h-px w-px overflow-hidden" aria-hidden="true">
        <label htmlFor={honey}>Sitio web</label>
        <input
          id={honey}
          name="website"
          type="text"
          tabIndex={-1}
          autoComplete="off"
          defaultValue=""
        />
      </div>
      <p id={`${id}-help`} className="text-[var(--fl-ink-2)]">
        Escríbenos si quieres hablar de tu comercio. Esta página no cobra.
      </p>
      <div>
        <StarBorder
          type="submit"
          disabled={status === 'sending'}
          backgroundColor="#000000"
          textColor="#b2fce4"
          color="#b2fce4"
          trailColor="#ffffff"
          borderColor="rgba(178, 252, 228, 0.45)"
          radius={999}
          thickness={1.25}
          stars={1}
          glow={0.35}
          sparkle={false}
          duration={9}
          hover="none"
          clickPulse={false}
          className="h-14 gap-3 px-7 py-0 text-lg leading-none font-extrabold md:h-16 md:px-8 md:text-xl [&_svg]:pointer-events-none [&_svg]:size-5 md:[&_svg]:size-6"
        >
          {status === 'sending' ? 'Enviando' : 'Enviar'}
          <ArrowRight aria-hidden="true" />
        </StarBorder>
      </div>
      {notice ? (
        <p role="status" className="font-semibold text-[var(--fl-black)]">
          {notice}
        </p>
      ) : null}
    </form>
  );
}
