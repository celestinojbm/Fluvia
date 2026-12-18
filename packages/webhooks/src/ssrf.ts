import { createHash } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

/**
 * Guard SSRF de webhooks salientes (webhook-delivery.md §4, OBLIGATORIO
 * antes del primer delivery real):
 *  - HTTPS obligatorio (HTTP solo cuando allowPrivateNetworks, i.e. local).
 *  - Puertos: 443 (y 80 solo local).
 *  - Se resuelven TODAS las IPs (v4/v6) y todas deben ser publicas.
 *  - El deliverer CONECTA a la IP validada (pinning anti DNS-rebinding) y
 *    re-valida en cada intento; la IP queda registrada en webhook_attempts.
 *  - Sin redirects: cualquier 3xx es fallo del intento.
 */

export class UnsafeWebhookUrlError extends Error {
  constructor(url: string, reason: string) {
    // RA-F65B-EXT-001: el mensaje viaja a logs y a webhook_events.last_error /
    // webhook_attempts.error (serializados en list/detail), así que JAMÁS debe
    // contener userinfo, query ni fragment de la URL rechazada.
    super(`Webhook URL rejected (${reason}): ${sanitizeUrlForDisplay(url)}`);
    this.name = 'UnsafeWebhookUrlError';
  }
}

/**
 * Representación de una URL segura para logs/errores/UI (RA-F65B-EXT-001):
 * conserva SOLO scheme+host(+puerto) y sustituye el resto por marcadores.
 * El PATH se redacta ENTERO — no hay forma fiable de distinguir un segmento
 * benigno de un token opaco (URLs estilo Slack), así que ningún segmento
 * individual sobrevive; query, fragment y userinfo se marcan redactados.
 */
export function sanitizeUrlForDisplay(rawUrl: string): string {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return '[unparseable URL]';
  }
  const cred = url.username !== '' || url.password !== '' ? '[REDACTED]@' : '';
  const path = url.pathname !== '' && url.pathname !== '/' ? '/[REDACTED_PATH]' : '';
  const query = url.search !== '' ? '?[REDACTED]' : '';
  const fragment = url.hash !== '' ? '#[REDACTED]' : '';
  return `${url.protocol}//${cred}${url.host}${path}${query}${fragment}`;
}

/**
 * Metadata SEGURA de una URL de webhook para resúmenes de auditoría
 * (RA-F65B-EXT-001): la auditoría jamás copia la URL cruda (podría funcionar
 * como credencial). `url_host` permite revisar el destino; `url_fingerprint`
 * (SHA-256 de la URL exacta, irreversible) permite correlacionar/verificar un
 * destino conocido sin revelarlo.
 */
export function webhookUrlAuditMetadata(rawUrl: string): {
  url_host: string;
  url_fingerprint: string;
} {
  const fingerprint = createHash('sha256').update(rawUrl, 'utf8').digest('hex');
  let host = '[unparseable]';
  try {
    host = new URL(rawUrl).host;
  } catch {
    /* URL no parseable: host placeholder, fingerprint sigue siendo útil */
  }
  return { url_host: host, url_fingerprint: `sha256:${fingerprint}` };
}

/**
 * Denylist de NOMBRES de parámetro de query que portan credenciales
 * (RA-F65B-EXT-001). Se compara por SEGMENTOS del nombre (separadores `-_.` y
 * camelCase), no por regex sobre la URL cruda: `api_key`, `apiKey`, `API-KEY`
 * y `access_token` caen igual; `keyword`/`author`/`signal` NO dan falso
 * positivo. Complementada con substrings fuertes sobre el nombre colapsado
 * (p. ej. `accesstoken`, `clientsecret` sin separadores).
 */
const SENSITIVE_QUERY_SEGMENTS = new Set([
  'token',
  'secret',
  'secrets',
  'password',
  'passwd',
  'pwd',
  'auth',
  'authorization',
  'signature',
  'sig',
  'key',
  'keys',
  'apikey',
  'credential',
  'credentials',
  'bearer',
]);
const SENSITIVE_COLLAPSED_SUBSTRINGS = [
  'token',
  'secret',
  'password',
  'passwd',
  'credential',
  'signature',
  'apikey',
  'accesskey',
];

function isSensitiveParamName(name: string): boolean {
  const segments = name
    .replace(/([a-z0-9])([A-Z])/gu, '$1 $2') // camelCase → palabras
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter(Boolean);
  if (segments.some((s) => SENSITIVE_QUERY_SEGMENTS.has(s))) return true;
  const collapsed = segments.join('');
  return SENSITIVE_COLLAPSED_SUBSTRINGS.some((s) => collapsed.includes(s));
}

/**
 * Busca material de credencial en la query string. Doble parseo estructurado
 * (no una regex débil): `URLSearchParams` (decodifica percent-encoding y
 * recorre TODOS los duplicados) + split manual por `&`/`;` (separador legado
 * que URLSearchParams no divide). Un nombre indecodificable se trata como
 * sensible (fail-closed). Devuelve el NOMBRE ofensor (nunca el valor).
 */
function findSensitiveQueryParam(url: URL): string | null {
  for (const [name] of url.searchParams) {
    if (isSensitiveParamName(name)) return name;
  }
  for (const part of url.search.replace(/^\?/u, '').split(/[&;]/u)) {
    if (!part) continue;
    const rawName = part.split('=')[0]!;
    let name: string;
    try {
      name = decodeURIComponent(rawName.replace(/\+/gu, ' '));
    } catch {
      return rawName; // percent-encoding roto: sospechoso, fail-closed
    }
    if (isSensitiveParamName(name)) return name;
  }
  return null;
}

/**
 * Expande una IPv6 (ya validada por `isIP`) a sus 16 bytes canónicos, incluida la
 * compresión `::` y un IPv4 embebido en notación con puntos (`::ffff:1.2.3.4`).
 * Devuelve null si no parsea. Trabajar sobre bytes es lo que hace la denylist
 * robusta: comparar por STRING deja pasar formas equivalentes no canónicas
 * (`0:0:0:0:0:0:0:1`, `::ffff:7f00:1`, el resto del rango `fe80::/10`, etc.).
 */
function ipv6ToBytes(ip: string): number[] | null {
  let s = ip.toLowerCase();
  const zone = s.indexOf('%');
  if (zone !== -1) s = s.slice(0, zone);

  // IPv4 embebido en notación con puntos → convertir el último cuarteto a 2 hextets.
  if (s.includes('.')) {
    const lastColon = s.lastIndexOf(':');
    if (lastColon === -1) return null;
    const quad = s
      .slice(lastColon + 1)
      .split('.')
      .map(Number);
    if (quad.length !== 4 || quad.some((n) => !Number.isInteger(n) || n < 0 || n > 255))
      return null;
    const hi = ((quad[0]! << 8) | quad[1]!).toString(16);
    const lo = ((quad[2]! << 8) | quad[3]!).toString(16);
    s = `${s.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = s.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 ? (halves[1] ? halves[1].split(':') : []) : null;
  let groups: string[];
  if (tail === null) {
    groups = head;
  } else {
    const missing = 8 - head.length - tail.length;
    if (missing < 1) return null;
    groups = [...head, ...Array<string>(missing).fill('0'), ...tail];
  }
  if (groups.length !== 8) return null;

  const bytes: number[] = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    const v = parseInt(g, 16);
    bytes.push((v >> 8) & 0xff, v & 0xff);
  }
  return bytes;
}

/**
 * Bloques IPv4 que NO son destino válido de un webhook (R-11). Fuente: registro
 * IANA «IPv4 Special-Purpose Address Registry» (RFC 6890 y sucesoras): todo
 * bloque no alcanzable globalmente, más los de documentación y benchmarking,
 * que nadie legítimo sirve y que algunas redes enrutan internamente.
 * `192.0.0.0/24` incluye dos anycast globales (PCP/TURN, `.9`/`.10`); ningún
 * receptor de webhooks vive ahí, así que se bloquea el bloque entero.
 */
const IPV4_DENY_CIDRS: readonly (readonly [string, number])[] = [
  ['0.0.0.0', 8], // «this network» (RFC 791)
  ['10.0.0.0', 8], // privada (RFC 1918)
  ['100.64.0.0', 10], // CGNAT compartida (RFC 6598)
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local: metadata de la nube (169.254.169.254)
  ['172.16.0.0', 12], // privada (RFC 1918)
  ['192.0.0.0', 24], // asignaciones de protocolo IETF (RFC 6890), p. ej. 192.0.0.170 NAT64
  ['192.0.2.0', 24], // TEST-NET-1 (RFC 5737)
  ['192.88.99.0', 24], // anycast de relays 6to4, deprecado (RFC 7526)
  ['192.168.0.0', 16], // privada (RFC 1918)
  ['198.18.0.0', 15], // benchmarking (RFC 2544): suele estar en redes de laboratorio internas
  ['198.51.100.0', 24], // TEST-NET-2 (RFC 5737)
  ['203.0.113.0', 24], // TEST-NET-3 (RFC 5737)
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reservado + broadcast 255.255.255.255
];

function ipv4ToInt(ip: string): number {
  return ip.split('.').reduce((acc, octet) => acc * 256 + Number(octet), 0);
}

const IPV4_DENY_RANGES = IPV4_DENY_CIDRS.map(([base, prefix]) => {
  const size = 2 ** (32 - prefix);
  const start = ipv4ToInt(base);
  return { start, end: start + size - 1 };
});

/**
 * Bloques DENTRO de `2000::/3` (unicast global) que tampoco son destino válido.
 * Fuera de `2000::/3` todo se rechaza por estructura (ver {@link isPrivateIp}).
 */
const IPV6_GLOBAL_DENY_PREFIXES: readonly (readonly [readonly number[], number])[] = [
  // `2001::/23` asignaciones IETF: Teredo `2001::/32` (lleva una IPv4 ofuscada
  // dentro), benchmarking `2001:2::/48`, ORCHID. Ningún receptor vive ahí.
  [[0x20, 0x01, 0x00], 23],
  [[0x20, 0x01, 0x0d, 0xb8], 32], // documentación (RFC 3849)
  // 6to4 `2002::/16` (deprecado, RFC 7526): los bytes 2-5 son una IPv4 que un
  // relay 6to4 entrega tal cual — `2002:a9fe:a9fe::` llega a 169.254.169.254.
  [[0x20, 0x02], 16],
  [[0x3f, 0xff, 0x00], 20], // documentación (RFC 9637)
];

function hasPrefix(bytes: readonly number[], prefix: readonly number[], bits: number): boolean {
  for (let i = 0; i * 8 < bits; i++) {
    const take = Math.min(8, bits - i * 8);
    const mask = (0xff << (8 - take)) & 0xff;
    if ((bytes[i]! & mask) !== (prefix[i]! & mask)) return false;
  }
  return true;
}

/**
 * `true` si la IP NO es un destino aceptable para un webhook saliente (R-11,
 * webhook-delivery.md §4). Falla cerrado: cualquier cosa que no sea una IP
 * parseable cuenta como privada.
 *
 * IPv6 se decide por estructura, no por lista de prohibidos: solo `2000::/3`
 * (el unicast global de IANA) puede ser público. Así quedan fuera de una vez
 * loopback, unspecified, ULA, link-local, site-local `fec0::/10` (deprecado,
 * pero algunos stacks lo enrutan), multicast, discard `100::/64`, NAT64 de uso
 * local `64:ff9b:1::/48`, SRv6 `5f00::/16` y cualquier bloque que IANA asigne
 * mañana. Las dos formas que llevan una IPv4 dentro se evalúan por esa IPv4:
 *  - v4-mapped `::ffff:a.b.c.d`;
 *  - NAT64 bien conocido `64:ff9b::/96` (RFC 6052): con DNS64, un host IPv6
 *    resuelve así un receptor IPv4 legítimo, pero `64:ff9b::7f00:1` es
 *    127.0.0.1 a través del traductor.
 */
export function isPrivateIp(ip: string): boolean {
  const family = isIP(ip);
  if (family === 4) {
    const n = ipv4ToInt(ip);
    return IPV4_DENY_RANGES.some((r) => n >= r.start && n <= r.end);
  }
  if (family === 6) {
    const b = ipv6ToBytes(ip);
    if (!b) return true; // IPv6 no parseable ⇒ rechazar por defecto
    const embeddedV4 = () => b.slice(12).join('.');
    // v4-mapped ::ffff:a.b.c.d → evaluar el IPv4 embebido con la denylist v4.
    if (b.slice(0, 10).every((x) => x === 0) && b[10] === 0xff && b[11] === 0xff) {
      return isPrivateIp(embeddedV4());
    }
    // NAT64 bien conocido 64:ff9b::/96 → evaluar el IPv4 embebido.
    if (hasPrefix(b, [0x00, 0x64, 0xff, 0x9b, 0, 0, 0, 0, 0, 0, 0, 0], 96)) {
      return isPrivateIp(embeddedV4());
    }
    // Fuera de 2000::/3 no hay unicast global: rechazar.
    if ((b[0]! & 0xe0) !== 0x20) return true;
    return IPV6_GLOBAL_DENY_PREFIXES.some(([prefix, bits]) => hasPrefix(b, prefix, bits));
  }
  return true; // no es una IP: rechazar por defecto
}

export interface SafeWebhookTarget {
  protocol: 'https:' | 'http:';
  hostname: string;
  port: number;
  path: string;
  /** IP validada primaria a la que se conecta (pinning). */
  ip: string;
  /**
   * TODAS las IPs validadas de la resolucion (V2-N2): ante error de CONEXION
   * el deliverer puede hacer failover a las demas sin re-resolver (cada una ya
   * paso la denylist; re-resolver aqui reabriria la ventana de rebinding).
   */
  ips: readonly string[];
}

export interface SsrfGuardOptions {
  /** SOLO local/test (forzado por config): permite redes privadas y HTTP. */
  allowPrivateNetworks?: boolean;
  /** Inyectable para tests deterministas. */
  resolve?: (hostname: string) => Promise<string[]>;
}

/** Validacion estatica de la URL (se usa tambien al REGISTRAR el endpoint). */
export function assertSafeWebhookUrl(rawUrl: string, opts: SsrfGuardOptions = {}): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new UnsafeWebhookUrlError(rawUrl, 'malformed URL');
  }
  const allowPrivate = opts.allowPrivateNetworks ?? false;
  if (url.protocol !== 'https:' && !(allowPrivate && url.protocol === 'http:')) {
    throw new UnsafeWebhookUrlError(rawUrl, 'https required');
  }
  if (url.username || url.password) {
    throw new UnsafeWebhookUrlError(rawUrl, 'credentials in URL');
  }
  // RA-F65B-EXT-001: una URL con material de credencial NO se acepta (ni se
  // "sanitiza" en silencio: cambiar el destino que el usuario escribió está
  // prohibido). Aplica en el registro Y en cada intento de entrega (este guard
  // corre en ambos): una fila legada con `?token=…` deja de entregarse
  // (fail-closed) con un error que no revela el secreto.
  if (url.hash !== '') {
    throw new UnsafeWebhookUrlError(rawUrl, 'fragment not allowed');
  }
  const sensitiveParam = findSensitiveQueryParam(url);
  if (sensitiveParam !== null) {
    throw new UnsafeWebhookUrlError(
      rawUrl,
      `credential-bearing query parameter "${sensitiveParam}" not allowed`
    );
  }
  const port = url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80;
  const allowedPorts = allowPrivate ? null : new Set([443]);
  if (allowedPorts && !allowedPorts.has(port)) {
    throw new UnsafeWebhookUrlError(rawUrl, `port ${port} not allowed`);
  }
  return url;
}

/** Resuelve y valida TODAS las IPs; devuelve el destino pineado. */
export async function resolveSafeWebhookTarget(
  rawUrl: string,
  opts: SsrfGuardOptions = {}
): Promise<SafeWebhookTarget> {
  const url = assertSafeWebhookUrl(rawUrl, opts);
  const allowPrivate = opts.allowPrivateNetworks ?? false;
  const hostname = url.hostname.replace(/^\[|\]$/g, '');

  let ips: string[];
  if (isIP(hostname)) {
    ips = [hostname];
  } else if (opts.resolve) {
    ips = await opts.resolve(hostname);
  } else {
    const results = await lookup(hostname, { all: true, verbatim: true });
    ips = results.map((r) => r.address);
  }
  if (ips.length === 0) throw new UnsafeWebhookUrlError(rawUrl, 'DNS resolved no addresses');
  if (!allowPrivate) {
    for (const ip of ips) {
      if (isPrivateIp(ip)) {
        throw new UnsafeWebhookUrlError(rawUrl, `resolves to non-public address ${ip}`);
      }
    }
  }
  return {
    protocol: url.protocol as 'https:' | 'http:',
    hostname,
    port: url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80,
    path: `${url.pathname}${url.search}`,
    ip: ips[0]!,
    ips,
  };
}
