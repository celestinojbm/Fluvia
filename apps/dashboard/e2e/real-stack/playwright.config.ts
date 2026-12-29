import { defineConfig } from '@playwright/test';

/** Verificación LOCAL contra el stack real (ver start.sh). No corre en CI. */
export default defineConfig({
  testDir: '.',
  testMatch: /.*\.spec\.ts/,
  timeout: 120_000,
  workers: 1,
  reporter: 'list',
  use: {
    // Los cambios de pantalla animados (movimiento.css) se comprueban aparte: aquí se
    // prueba el recorrido. Chromium 149 con las opciones de Playwright deja sin pintar
    // la página nueva cuando hay transición entre documentos.
    contextOptions: { reducedMotion: 'reduce' },
    launchOptions: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE
      ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE }
      : {},
  },
});
