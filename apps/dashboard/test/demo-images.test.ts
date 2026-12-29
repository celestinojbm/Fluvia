import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEMO_PRODUCT_IMAGES } from '../../../packages/commerce/src/demo-images';

const pub = (app: string) => resolve(__dirname, `../../${app}/public`);

describe('imágenes de demostración: conjunto cerrado, con origen y licencia', () => {
  it('cada referencia existe, idéntica, en el dashboard y en el checkout', () => {
    for (const img of DEMO_PRODUCT_IMAGES) {
      const a = resolve(pub('dashboard'), img.ref);
      const b = resolve(pub('checkout'), img.ref);
      expect(existsSync(a), a).toBe(true);
      const hash = (p: string) => createHash('sha256').update(readFileSync(p)).digest('hex');
      expect(hash(b)).toBe(hash(a));
    }
  });

  it('no hay imágenes servidas sin registro de origen y licencia', () => {
    const base = DEMO_PRODUCT_IMAGES.map((i) => i.ref);
    // Las versiones grandes solo las enseña el panel; el checkout no muestra fotos.
    const grandes = DEMO_PRODUCT_IMAGES.flatMap((i) => (i.large ? [i.large.ref] : []));
    for (const [app, refs] of [
      ['dashboard', [...base, ...grandes]],
      ['checkout', base],
    ] as const) {
      const files = readdirSync(resolve(pub(app), 'catalog')).map((f) => `catalog/${f}`);
      expect(files.sort()).toEqual([...refs].sort());
    }
  });

  it('solo CC0 1.0 con página de origen', () => {
    for (const img of DEMO_PRODUCT_IMAGES) {
      expect(img.license).toBe('CC0-1.0');
      expect(img.sourceUrl).toMatch(/^https:\/\/(www\.flickr\.com|stocksnap\.io)\//);
      expect(img.ref).toMatch(/^catalog\/[a-z0-9-]{1,48}\.jpg$/);
    }
  });
});
