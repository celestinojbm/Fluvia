# Registro de riesgos

Estado: Activo · Se revisa al cierre de cada fase

| ID | Riesgo | Clase | Prob. | Impacto | Mitigación | Dueño/Estado |
|----|--------|-------|-------|---------|------------|--------------|
| R-01 | Drift entre proyección de balance y ledger | Financiero | Baja | Crítico | Guard optimista + `rebuildProjection` race-safe + drift check programado con alerta + script externo en CI — **todo construido y probado (F2-05/06)**; alerta por métricas formales llega con F1-07 | Mitigado |
| R-02 | Duplicación de efectos por retry/carrera | Financiero | Baja | Crítico | Ambas capas probadas: ledger (F2-08) y API (F2-09/10: claim en la misma tx que el efecto, crash pre/post-COMMIT, carrera N→1, property efectos==1) — Gate Idempotencia 🟢 técnico. Residual: cablear los endpoints de pagos F3-02 con esta capa (patrón ya probado en HTTP) | Mitigado |
| R-03 | Tenant escape | Seguridad | Baja | Crítico | Defensa en profundidad + RLS forzado + suite de escape en CI | Parcialmente mitigado (spike verde) |
| R-04 | Pérdida de eventos salientes/entrantes | Operativo | Baja | Alto | Ambos planos durables construidos y probados: outbox+relay (F2-11) e inbox con firma/dedup/DLQ (F2-12); faltan consumidores/productores reales (F3-03/F3-07) | Mitigado (infra); residual en F3 |
| R-05 | Estado ambiguo del proveedor tratado como fallo → doble cobro | Financiero | Media | Alto | Estado `indeterminate` + consulta/webhook/conciliación; nunca retry ciego (§23) | Abierto (diseño listo) |
| R-06 | Codificar supuestos legales sin jurisdicción definida | Regulatorio | Media | Alto | País abstracto; matriz PEND-001 bloquea Fase 5; nada legal en código | Mitigado por proceso |
| R-07 | Presentar sandbox como capacidad productiva | Regulatorio | Baja | Crítico | Production gates con evidencia obligatoria; lenguaje de docs; Nivel A | Mitigado por gobernanza |
| R-08 | Deuda del spike tratada como base definitiva sin revisión | Técnico | Media | Medio | Spike marcado como revisable; F1-03/F2-01 lo migran formalmente | Abierto |
| R-09 | Complejidad del monorepo crece sin dueño humano | Operativo | Media | Medio | Backlog único, ADRs, regla de dependencia justificada en PR | Abierto |
| R-10 | Dependencia AGPL u otra licencia viral entra al árbol | Legal | Baja | Alto | Revisión de licencia por dependencia nueva (CONTRIBUTING) + scanning CI (F1-02) | Mitigado por proceso |
| R-11 | SSRF vía webhooks salientes | Seguridad | Media | Alto | Guard obligatorio pre-primer-delivery (F3-07, bloqueante): DNS pinning, re-validación por intento, sin redirects. 2026-12-18: denylist IPv4 = bloques no alcanzables globalmente del registro IANA de uso especial (+ documentación, benchmarking, multicast); IPv6 solo `2000::/3` salvo v4-mapped y NAT64 `64:ff9b::/96`, que se juzgan por su IPv4; 6to4, Teredo, SIIT y NAT64 de uso local ya no cuelan una IPv4 interna. Residual: un NAT64 con prefijo propio del operador (NSP, RFC 6052) en la red de egreso es indistinguible de una IPv6 pública; si se adopta, hay que añadir ese prefijo al guard (webhook-delivery.md §4) | Mitigado (2026-12-18) |
| R-12 | Passwords dev de roles BD reutilizados fuera de local | Seguridad | Baja | Alto | Guard de entorno EN CÓDIGO desde F1-09 (AUD-P2-008): fuera de local/test la migración aborta si el rol no llega aprovisionado con credenciales gestionadas; passwords dev imposibles de crear fuera de local por la vía de migraciones | Mitigado (2026-07-05) |
| R-13 | Licencias de referencias no verificadas en vivo (proxy de sesión) | Legal | Baja | Medio | F0-VER antes de adoptar cualquier código de referencia | Abierto |
| R-14 | Sobregiro contable en operaciones two-legged (release/refund > saldo) | Financiero | — | Crítico | Guard `nonNegativeAccounts` bajo locks + golden tests (AUD-P1-010, lote AUD-1) | **Cerrado 2026-07-04** |
| R-15 | Entrada cross-tenant/cross-moneda en `ledger_entries` si el servicio se puentea | Financiero | — | Crítico | FK compuesta a nivel de motor + tests SQL crudo (AUD-P1-001, migración 0008) | **Cerrado 2026-07-04** |
| R-16 | Robo de API keys sin MFA/rate limiting en el plano de sesión | Seguridad | Media | Alto | F1-04b ampliado (AUD-P1-006): MFA TOTP + step-up + rate limiting antes de usuarios reales; live keys bloqueadas (decisión #19) | Abierto (gate de sandbox) |
| R-17 | Credenciales dev conectando a una base no-local por variables ausentes | Operativo | — | Alto | Anti-mezcla en `dbUrlsFromEnv` + `@fluvia/config`: arranque falla fuera de local sin URLs explícitas (AUD-P2-014) | **Cerrado 2026-07-04** |
