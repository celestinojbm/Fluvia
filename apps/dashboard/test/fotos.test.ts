import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEMO_PRODUCT_IMAGES } from '../../../packages/commerce/src/demo-images';
import { PRESENTATION_IMAGES } from '../../../packages/commerce/src/presentation-images';
import { fotoSrc } from '../app/lib/fotos';

/** Ancho y alto reales de un WebP con pérdida (cabecera VP8). */
function medidas(f: string) {
  const b = readFileSync(f);
  expect(b.subarray(8, 16).toString('latin1')).toBe('WEBPVP8 ');
  return [b.readUInt16LE(26) & 0x3fff, b.readUInt16LE(28) & 0x3fff] as const;
}
const PUB = resolve(__dirname, '../public');

describe('fotos a la definición de la pantalla', () => {
  it('ofrece la versión grande cuando existe y deja la de siempre como base', () => {
    expect(fotoSrc('catalog/agua.jpg', '296px')).toEqual({
      src: '/catalog/agua.jpg',
      srcSet: '/catalog/agua.jpg 480w, /catalog/agua-768.webp 768w',
      sizes: '296px',
    });
    expect(fotoSrc('/presentacion/portada.jpg', '420px')).toMatchObject({
      srcSet: '/presentacion/portada.jpg 640w, /presentacion/portada-768.webp 768w',
    });
  });
  it('sin versión grande no inventa ninguna', () => {
    expect(fotoSrc('catalog/tienda-velas.jpg', '296px')).toEqual({
      src: '/catalog/tienda-velas.jpg',
    });
  });
  it('lo declarado es lo que mide el archivo, registrado en la fuente de verdad', () => {
    const conGrande = [...DEMO_PRODUCT_IMAGES, ...PRESENTATION_IMAGES].filter((i) => i.large);
    expect(conGrande).toHaveLength(12);
    for (const i of conGrande) {
      const { srcSet } = fotoSrc(i.ref, '1px') as { srcSet: string };
      expect(srcSet).toContain(`/${i.large!.ref} ${i.large!.width}w`);
      const f = resolve(PUB, i.large!.ref);
      expect(existsSync(f), f).toBe(true);
      expect(medidas(f)[0]).toBe(i.large!.width);
      expect(readFileSync(f).includes(Buffer.from('EXIF'))).toBe(false);
      expect(createHash('sha256').update(readFileSync(f)).digest('hex')).not.toBe(i.originalSha256);
    }
  });
});
