import { MESSAGES, type Locale } from '../../messages';

/**
 * Vista de link no disponible (inexistente/deshabilitado), o de avería pasajera
 * con `retryHref` (el enlace puede ser bueno: se ofrece reintentar). Presentación
 * pura (sin interactividad) reutilizando el estilo `.checkout` y el mismo mensaje
 * anti-enumeración que la vista `not_found` del checkout alojado.
 */
export function LinkUnavailable({ locale, retryHref }: { locale: Locale; retryHref?: string }) {
  const t = MESSAGES[locale];
  return (
    <main className="checkout">
      <h1>{t.title}</h1>
      <p className="error" role="alert">
        {retryHref ? t.linkRetry : t.notFound}
      </p>
      {retryHref ? (
        <p>
          <a href={retryHref}>{t.retry}</a>
        </p>
      ) : null}
      <p className="notice">{t.sandboxNotice}</p>
    </main>
  );
}
