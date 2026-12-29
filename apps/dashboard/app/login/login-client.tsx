'use client';

import { useState } from 'react';
import { CSRF_HEADER, CSRF_HEADER_VALUE } from '../lib/csrf-header';
import { FluviaLogo } from '../lib/brand';
import { MESSAGES, type Locale } from '../messages';

/**
 * Formulario de login (F3-09b). Envía credenciales al route handler `/api/session`
 * (server-side), que las proxya a la API y, si hay sesión, fija la cookie httpOnly
 * `fluvia_session`. El navegador nunca sostiene el token; en éxito redirige a `/`.
 * MFA queda fuera de alcance: si la cuenta lo exige, se avisa (no se simula).
 */

type Phase = 'idle' | 'submitting' | 'error' | 'mfa' | 'blocked';

export function LoginForm({ locale }: { locale: Locale }) {
  const t = MESSAGES[locale];
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [phase, setPhase] = useState<Phase>('idle');

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setPhase('submitting');
    try {
      const res = await fetch('/api/session', {
        method: 'POST',
        headers: { 'content-type': 'application/json', [CSRF_HEADER]: CSRF_HEADER_VALUE },
        body: JSON.stringify({ email, password }),
      });
      if (res.status === 200) {
        window.location.assign('/');
        return;
      }
      // 403 = el guard de origen, no las credenciales: decir «datos incorrectos»
      // mandaría al operador a cambiar una contraseña que está bien.
      if (res.status === 403) {
        setPhase('blocked');
        return;
      }
      const body = (await res.json().catch(() => ({}))) as { reason?: string };
      setPhase(body.reason === 'mfa' ? 'mfa' : 'error');
    } catch {
      setPhase('error');
    }
  }

  return (
    <main className="auth" aria-labelledby="login-title">
      <p className="auth-brand">
        <FluviaLogo height={26} />
      </p>
      <h1 id="login-title">{t.loginTitle}</h1>
      <form onSubmit={submit}>
        <label htmlFor="email">{t.emailLabel}</label>
        <input
          id="email"
          type="email"
          autoComplete="username"
          required
          value={email}
          onChange={(e) => setEmail(e.target.value)}
        />

        <label htmlFor="password">{t.passwordLabel}</label>
        <input
          id="password"
          type="password"
          autoComplete="current-password"
          required
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />

        {phase === 'error' && (
          <p className="error" role="alert">
            {t.loginError}
          </p>
        )}
        {phase === 'blocked' && (
          <p className="error" role="alert">
            {t.actionError}
          </p>
        )}
        {phase === 'mfa' && (
          <p className="error" role="alert">
            {t.mfaUnsupported}
          </p>
        )}

        <button type="submit" className="primary" disabled={phase === 'submitting'}>
          {phase === 'submitting' ? t.signingIn : t.signIn}
        </button>
      </form>
      <p className="notice">{t.sandboxNotice}</p>
      <p>
        <a href={locale === 'en' ? '/signup?lang=en' : '/signup'}>{t.signupLink}</a>
      </p>
    </main>
  );
}
