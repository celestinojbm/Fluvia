import { describe, expect, it } from 'vitest';
import { isPrivateIp, resolveSafeWebhookTarget, UnsafeWebhookUrlError } from '../src/index.js';

/**
 * R-11 (SSRF vía webhooks salientes): rangos del registro IANA de direcciones
 * de uso especial. Cada bloque se prueba en sus dos bordes y con los vecinos
 * inmediatos fuera de él, para que un error de máscara (un /15 tratado como
 * /16, un off-by-one) haga fallar el test.
 */
describe('isPrivateIp — IPv4 (registro IANA de uso especial)', () => {
  const blocks: readonly [string, string, string, string, string][] = [
    // [nombre, primera, última, vecino anterior, vecino posterior]
    ['this-network 0/8', '0.0.0.0', '0.255.255.255', '', '1.0.0.0'],
    ['RFC1918 10/8', '10.0.0.0', '10.255.255.255', '9.255.255.255', '11.0.0.0'],
    ['CGNAT 100.64/10', '100.64.0.0', '100.127.255.255', '100.63.255.255', '100.128.0.0'],
    ['loopback 127/8', '127.0.0.0', '127.255.255.255', '126.255.255.255', '128.0.0.0'],
    ['link-local 169.254/16', '169.254.0.0', '169.254.255.255', '169.253.255.255', '169.255.0.0'],
    ['RFC1918 172.16/12', '172.16.0.0', '172.31.255.255', '172.15.255.255', '172.32.0.0'],
    ['IETF 192.0.0/24', '192.0.0.0', '192.0.0.255', '191.255.255.255', '192.0.1.0'],
    ['TEST-NET-1 192.0.2/24', '192.0.2.0', '192.0.2.255', '192.0.1.255', '192.0.3.0'],
    ['6to4 relay 192.88.99/24', '192.88.99.0', '192.88.99.255', '192.88.98.255', '192.88.100.0'],
    ['RFC1918 192.168/16', '192.168.0.0', '192.168.255.255', '192.167.255.255', '192.169.0.0'],
    ['benchmark 198.18/15', '198.18.0.0', '198.19.255.255', '198.17.255.255', '198.20.0.0'],
    ['TEST-NET-2 198.51.100/24', '198.51.100.0', '198.51.100.255', '198.51.99.255', '198.51.101.0'],
    ['TEST-NET-3 203.0.113/24', '203.0.113.0', '203.0.113.255', '203.0.112.255', '203.0.114.0'],
    ['multicast 224/4', '224.0.0.0', '239.255.255.255', '223.255.255.255', ''],
    ['reservado 240/4', '240.0.0.0', '255.255.255.255', '', ''],
  ];

  for (const [name, first, last, before, after] of blocks) {
    it(`${name}: bordes bloqueados, vecinos públicos permitidos`, () => {
      expect(isPrivateIp(first), first).toBe(true);
      expect(isPrivateIp(last), last).toBe(true);
      if (before) expect(isPrivateIp(before), before).toBe(false);
      if (after) expect(isPrivateIp(after), after).toBe(false);
    });
  }

  it('casos concretos que antes pasaban el guard', () => {
    for (const ip of ['192.0.0.170', '192.0.2.1', '198.18.0.1', '198.19.1.1', '203.0.113.7']) {
      expect(isPrivateIp(ip), ip).toBe(true);
    }
  });

  it('IPs públicas reales siguen permitidas', () => {
    for (const ip of ['1.1.1.1', '8.8.8.8', '93.184.216.34', '140.82.112.3', '223.255.255.254']) {
      expect(isPrivateIp(ip), ip).toBe(false);
    }
  });
});

describe('isPrivateIp — IPv6: solo 2000::/3 puede ser público', () => {
  it('bloquea formas que llevan una IPv4 interna (bypass del guard anterior)', () => {
    for (const ip of [
      '64:ff9b::7f00:1', // NAT64 → 127.0.0.1
      '64:ff9b::127.0.0.1', // NAT64 en notación con puntos
      '64:ff9b::a9fe:a9fe', // NAT64 → 169.254.169.254 (metadata)
      '64:ff9b::a00:1', // NAT64 → 10.0.0.1
      '64:ff9b:1::a00:1', // NAT64 de uso local (RFC 8215): siempre bloqueado
      '2002:7f00:1::', // 6to4 → 127.0.0.1
      '2002:a9fe:a9fe::1', // 6to4 → 169.254.169.254
      '2002:5db8:d822::1', // 6to4 con IPv4 pública: 6to4 está deprecado, se bloquea igual
      '2001:0:4136:e378:8000:63bf:3fff:fdd2', // Teredo
      '2001:2::1', // benchmarking
      '2001:1ff:ffff::1', // borde superior de 2001::/23
      '::ffff:0:7f00:1', // SIIT (RFC 2765) → 127.0.0.1
      '::127.0.0.1', // v4-compatible (deprecado)
      '::8.8.8.8', // v4-compatible con IPv4 pública: deprecado, bloqueado
    ]) {
      expect(isPrivateIp(ip), ip).toBe(true);
    }
  });

  it('bloquea bloques especiales fuera de 2000::/3 y de documentación', () => {
    for (const ip of [
      'fec0::1', // site-local (deprecado)
      'feff::1', // borde superior de fec0::/10
      '100::1', // discard-only
      '5f00::1', // SRv6 SIDs
      '4000::1', // sin asignar
      'e000::1', // sin asignar
      '2001:db8::1', // documentación
      '2001:db8:ffff::1',
      '3fff::1', // documentación (RFC 9637)
      '3fff:fff::1', // borde superior de 3fff::/20
      'fe80::1%eth0', // link-local con zona
    ]) {
      expect(isPrivateIp(ip), ip).toBe(true);
    }
  });

  it('IPv6 público legítimo sigue permitido (sin falsos positivos en los bordes)', () => {
    for (const ip of [
      '2606:4700:4700::1111',
      '2001:4860:4860::8888',
      '2a00:1450:4001:81b::200e',
      '2001:200::1', // justo después de 2001::/23
      '2001:db9::1', // justo después de 2001:db8::/32
      '2003::1', // justo después de 2002::/16
      '3fff:1000::1', // justo después de 3fff::/20
      '3ffe::1', // justo antes de 3fff::/20
      '64:ff9b::808:808', // NAT64 → 8.8.8.8 (DNS64 legítimo)
      '64:ff9b::8.8.8.8',
      '::ffff:8.8.8.8', // v4-mapped público
    ]) {
      expect(isPrivateIp(ip), ip).toBe(false);
    }
  });

  it('no-IPs y basura fallan cerrado', () => {
    for (const value of ['', 'localhost', 'example.com', '1.2.3', '::g', '1:2:3:4:5:6:7:8:9']) {
      expect(isPrivateIp(value), value).toBe(true);
    }
  });
});

describe('resolveSafeWebhookTarget — los bypass no llegan a conectar', () => {
  const resolveTo = (ips: string[]) => () => Promise.resolve(ips);

  it('rechaza un host cuyo DNS devuelve NAT64 → loopback', async () => {
    await expect(
      resolveSafeWebhookTarget('https://hooks.example.com/x', {
        resolve: resolveTo(['64:ff9b::7f00:1']),
      })
    ).rejects.toThrow(UnsafeWebhookUrlError);
  });

  it('rechaza si UNA sola de las IPs resueltas es 6to4 hacia metadata', async () => {
    await expect(
      resolveSafeWebhookTarget('https://hooks.example.com/x', {
        resolve: resolveTo(['93.184.216.34', '2002:a9fe:a9fe::1']),
      })
    ).rejects.toThrow(/non-public address 2002:a9fe:a9fe::1/);
  });

  it('rechaza un literal IPv6 NAT64 en la URL', async () => {
    await expect(resolveSafeWebhookTarget('https://[64:ff9b::a9fe:a9fe]/x')).rejects.toThrow(
      UnsafeWebhookUrlError
    );
  });

  it('acepta NAT64 hacia una IPv4 pública (red IPv6-only con DNS64)', async () => {
    const target = await resolveSafeWebhookTarget('https://hooks.example.com/x', {
      resolve: resolveTo(['64:ff9b::5db8:d822']),
    });
    expect(target.ip).toBe('64:ff9b::5db8:d822');
  });
});
