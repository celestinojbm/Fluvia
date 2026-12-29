/**
 * Fotos servidas por la propia app, a la definición de cada pantalla.
 *
 * Las que tienen una versión mayor en origen la ofrecen con `srcset`: el
 * navegador elige según el tamaño en pantalla y su densidad. Las demás ya se
 * sirven a su resolución nativa máxima; ampliarlas no añadiría detalle.
 * Copia de `large` en packages/commerce (lo comprueba test/fotos.test.ts).
 */
const GRANDES: Record<string, readonly [base: number, grande: string, ancho: number]> = {
  'catalog/agua.jpg': [480, 'catalog/agua-768.webp', 768],
  'catalog/boligrafos.jpg': [480, 'catalog/boligrafos-720.webp', 720],
  'catalog/cafe-grano.jpg': [480, 'catalog/cafe-grano-768.webp', 768],
  'catalog/cuaderno.jpg': [480, 'catalog/cuaderno-641.webp', 641],
  'catalog/huevos.jpg': [480, 'catalog/huevos-768.webp', 768],
  'catalog/jugo-naranja.jpg': [480, 'catalog/jugo-naranja-683.webp', 683],
  'catalog/pan.jpg': [480, 'catalog/pan-683.webp', 683],
  'catalog/platanos.jpg': [480, 'catalog/platanos-768.webp', 768],
  'catalog/queso.jpg': [480, 'catalog/queso-684.webp', 684],
  'catalog/refresco.jpg': [480, 'catalog/refresco-683.webp', 683],
  'presentacion/portada.jpg': [640, 'presentacion/portada-768.webp', 768],
  'presentacion/restaurantes.jpg': [640, 'presentacion/restaurantes-768.webp', 768],
};

/** Atributos para `<img>`. `ref` admite `catalog/…` y `/catalog/…`; `sizes` es el ancho en pantalla. */
export function fotoSrc(
  ref: string,
  sizes: string
): { src: string; srcSet?: string; sizes?: string } {
  const limpio = ref.replace(/^\//, '');
  const g = GRANDES[limpio];
  if (!g) return { src: `/${limpio}` };
  return { src: `/${limpio}`, srcSet: `/${limpio} ${g[0]}w, /${g[1]} ${g[2]}w`, sizes };
}
