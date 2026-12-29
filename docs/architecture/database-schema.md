# Esquema de base de datos

Estado: Vivo · Se actualiza con cada migración. Fuente de verdad: `packages/db/migrations/*.sql`.

## Estado actual (spike de Fase 0)

Migraciones aplicadas y verificadas contra PostgreSQL 16:

| Migración                               | Contenido                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `0001_foundation.sql`                   | `tenants`, `api_keys`, `ledger_accounts`, `ledger_transactions`, `ledger_entries`, `outbox_events`, `idempotency_keys`, `payment_intents` (mínima), `raw_provider_payloads_dlq`; función `fluvia_forbid_mutation()` + triggers: DELETE/TRUNCATE bloqueados en todas las tablas core, UPDATE bloqueado en `ledger_entries`, `ledger_transactions`, DLQ                                                                                                                                                                                                                                                                                                                                                                    |
| `0002_enable_rls.sql`                   | Roles `fluvia_app` (RLS forzado) y `fluvia_worker` (BYPASSRLS); grants sin DELETE; `ENABLE`+`FORCE ROW LEVEL SECURITY`; política `tenant_isolation` (`USING`/`WITH CHECK` por `app.tenant_id`); `tenants` solo self-read; `authenticate_api_key()` SECURITY DEFINER con `search_path` fijo                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `0003_identity_tenancy.sql`             | **F1-03**: `tenants`→`organizations` (rename + `slug` único con backfill); `users` (global, unique por `lower(email)`), `memberships` (rol RBAC, unique tenant+user), `merchants` (país/moneda default CO/COP, status active/frozen); triggers de inmutabilidad; RLS: `tenant_isolation` en memberships/merchants y política especial `user_visible_via_membership` en `users` (SELECT solo con membresía activa compartida; sin política de escritura → INSERT/UPDATE denegado al rol app); `authenticate_api_key()` recreada contra `organizations`                                                                                                                                                                    |
| `0004_auth_sessions.sql`                | **F1-04a**: `sessions` (token solo como SHA-256, expiración, revocación, ip/UA), `email_verification_tokens` (un solo uso), lockout en `users` (`failed_login_attempts`, `locked_until`); rol **`fluvia_auth`** — único con acceso a users/sessions/tokens (política `auth_plane_access` acotada al rol); acceso de `fluvia_app`/`fluvia_worker` a sessions/tokens REVOCADO; `auth_list_memberships()` SECURITY DEFINER para elegir contexto de tenant tras login                                                                                                                                                                                                                                                        |
| `0005_api_key_scopes.sql`               | **F1-04c**: `api_keys` + `scopes TEXT[]`, `environment` (test/live), `key_prefix` visible, `created_by_user_id`, `last_used_at`; `authenticate_api_key()` recreada (DROP+CREATE por cambio de retorno) devolviendo scopes+environment y tocando `last_used_at` con throttle de 60s                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `0006_audit_log.sql`                    | **F1-05**: `audit_events` append-only (triggers UPDATE/DELETE/TRUNCATE + sin grant de UPDATE): actor, tenant, acción, recurso, resultado, risk_level, razón, before/after redactados, ip/UA/request_id; RLS: `tenant_isolation` para el plano app y política `auth_plane_audit` (INSERT-only, solo eventos sin tenant) para `fluvia_auth`                                                                                                                                                                                                                                                                                                                                                                                |
| `0007_ledger_core.sql`                  | **F2-01/F2-02**: `ledger_transactions` + `source_type`/`source_id`/`reverses_tx_id` (enlace causal y de reversión, catálogo de reasons ampliado); `balance_projections` separada (backfill + contracción de `ledger_accounts` a pura definición) con RLS+inmutabilidad; **constraint triggers diferidos**: `ledger_entries_balanced` (balanceo por tx y moneda al COMMIT — imposible desbalancear incluso como superusuario) y `ledger_transactions_nonempty` (sin cabeceras huérfanas)                                                                                                                                                                                                                                  |
| `0073_payment_intent_settlement_fx.sql` | **#84 (base multimoneda)**: `payment_intents` + `settlement_currency`, `settlement_amount` (BIGINT, unidades menores), `fx_rate` (`NUMERIC(24,12)`, exacto), `fx_rate_source`, `fx_rate_as_of` — moneda/monto de liquidación y tasa con fuente y vigencia, fijadas en el INSERT. CHECK `payment_intents_settlement_fx_coherent`: todo o nada, moneda distinta a `currency`, monto y tasa > 0, fuente `^[a-z0-9][a-z0-9_.:-]{0,63}$`, vigencia ≤ `created_at` + 5 min. Trigger `payment_intents_fx_immutable` (`FLUVIA_FX_IMMUTABLE`): no se re-tasa ni se añade tasa después de crear. Hereda RLS/grants de `payment_intents`; sin tabla nueva. (Las migraciones 0008–0072 se documentan en sus propias cabeceras.)      |
| `0076_fx_rates.sql`                     | **#83 (tasa BCV, 1ª rebanada)**: `fx_rates` — tasas publicadas (`base`, `quote`, `rate` `NUMERIC(24,12)` > 0, `source` sin `:` y ≤ 55 caracteres, `as_of`, `recorded_at` fijado por el motor, `recorded_by`). Una tasa por publicación (`fx_rates_one_per_publication` sobre base/quote/source/as_of); append-only (sin UPDATE/DELETE/TRUNCATE); vigencia futura rechazada (`FLUVIA_FX_RATE_FUTURE`, tolerancia 5 min). Global, sin RLS (referencia de mercado). Solo `SELECT` para `fluvia_app` (`fluvia_worker` sin privilegios, ADR-0011); registrar es plano de plataforma (`FxRateAdmin.record`, auditado). La marca `:fallback` la deriva `resolveFxRate`, nunca se registra. (0074–0075 las usa otra PR abierta.) |

| `0046_pos_sale_single_charge.sql` | **POS — una venta, como máximo un cobro exitoso** (no destructiva, sin reescritura de filas). `payment_links` + `single_charge` (default `false` = multiuso de siempre; inmutable por trigger) + `checkout_tracking_since` (`now()` STABLE: filas existentes = instante de la migración, nuevas = su creación; `created_at < checkout_tracking_since` ⇒ historial de la venta PARCIAL). `payment_intents` + `payment_link_id` (FK compuesta `(payment_link_id, tenant_id)` → no cruza tenant; NULL = intent directo o anterior) + `single_charge_link_id` DERIVADA por trigger `BEFORE INSERT` desde la política del link (el caller no puede fijarla; ambas inmutables). **Invariante en el motor**: índice ÚNICO parcial `payment_intents_single_charge_uq (single_charge_link_id)` para todo estado salvo `created`/`requires_*`/`failed`/`canceled` — dos intents de la misma venta no pueden estar a la vez cobrando o cobrados; un desenlace incierto (`processing`) retiene la venta. Sin tablas nuevas: clasificación y RLS heredadas (`payment_links`/`payment_intents`, tenant-scoped, RLS forzado). |
| `0047_pos_sale_release_guard.sql` | **POS — cierre de dos huecos de 0046** (no destructiva). (1) Trigger `payment_intents_single_charge_release_guard` (`BEFORE UPDATE OF status`), solo para intents de cobro único: estado que retiene la venta → `canceled` RECHAZADO (una cancelación local de `authorized` no anula nada en el proveedor); → `failed` solo con attempt `failed` y ningún attempt vivo/cobrado. Vale para servicio, ruta y SQL directo con `fluvia_app`; los links multiuso no cambian y la FSM tampoco. (2) `fluvia_payment_intent_link_derive()` falla CERRADO (`FLUVIA_LINK_NOT_VISIBLE`) si el invocador no ve el link declarado (antes dejaba `single_charge_link_id` NULL y el intent escapaba del índice); `search_path` fijado y nombres calificados en las tres funciones. |
| `0054_merchant_directory.sql` | **Directorio «Dónde comprar»**. `merchant_directory_profiles`: un perfil por comercio, **tenant-scoped (RLS forzado)**, sin DELETE (la baja es `visibility = 'hidden'`). Visibilidad EXPLÍCITA (`draft` → `published` solo por acción auditada del comercio; `published_at` ⇔ publicado por CHECK). Solo campos redactados para el público: nombre comercial, categoría (lista cerrada), ciudad, zona, resumen ≤ 280, canales, foto del conjunto cerrado `presentacion/*.jpg`. `is_demo` marca registros sintéticos. No declara servicios financieros. Lectura pública cross-tenant SOLO por `directory_search` / `directory_profile` / `directory_cities` (SECURITY DEFINER, `search_path` fijo, EXECUTE solo `fluvia_app`): perfiles publicados de comercios `active` de organizaciones vigentes, sin `tenant_id` ni `merchant_id`. Clasificación: pública si publicado; interna en borrador/retirado. |

Runner: `packages/db/src/migrate.ts` — orden lexicográfico, una transacción por archivo, registro en `schema_migrations`, `pg_advisory_lock` anti-concurrencia.

## Cambios ya decididos para Fase 1/2 (no aplicados)

1. ~~`tenants` → modelo completo (F1-03)~~ **Aplicado en `0003_identity_tenancy.sql`.**
2. Excepción de purga administrada para `idempotency_keys` expiradas (clasificación de datos; F1-09).
3. ~~`ledger_transactions` causal + `balance_projections` + constraint de balanceo~~ **Aplicado en `0007_ledger_core.sql`.**
4. Tablas de inbox (`provider_events`) y webhooks salientes (F3).

## Planes de cuotas — `0081_installment_plans.sql` (#93)

Moneda del **contrato** separada de la moneda de **pago**, en el plan y en cada cuota. El plan y la cuota no existían en el esquema; esta migración los crea.

| Tabla | Columnas | Clasificación |
|-------|----------|---------------|
| `installment_plans` | `tenant_id`, `merchant_id`, `customer_id`, `contract_currency` `CHAR(3)`, `contract_amount` `BIGINT` (unidades menores), `payment_currency` `CHAR(3)`, `installment_count` `SMALLINT` (1–60, cota técnica), `created_at` | Financiero-operativo · tenant-scoped (RLS `ENABLE`+`FORCE`, política `tenant_isolation`) · append-only, no se purga |
| `installments` | `tenant_id`, `plan_id`, `sequence` `SMALLINT`, `due_date` `DATE`, `contract_currency`, `contract_amount` `BIGINT` (en la moneda del contrato), `payment_currency`, `created_at` | Igual que el plan |

Reglas que hace cumplir el motor:

- **Dos columnas, nunca una**: `contract_currency` y `payment_currency` son `NOT NULL` con formato ISO 4217 en ambas tablas. Pueden coincidir; ninguna se infiere de la otra.
- **La cuota no contradice a su plan**: FK compuesta `installments_plan_terms_fk` `(plan_id, tenant_id, contract_currency, payment_currency)` → `installment_plans_terms_key`. También impide cruzar tenant (patrón AUD-P1-001, como las FK compuestas del plan a `merchants` y `customers`).
- **El calendario cuadra al COMMIT**: constraint triggers diferidos `installment_plans_schedule_complete` e `installments_schedule_complete` (`fluvia_installment_plan_assert_schedule()`, `FLUVIA_INSTALLMENT_SCHEDULE`, SQLSTATE `23514`): exactamente `installment_count` cuotas numeradas 1..N, la suma de `contract_amount` de las cuotas es el `contract_amount` del plan, y los vencimientos son estrictamente crecientes. Atrapa también la cuota añadida después a un plan ya confirmado.
- **Términos inmutables**: sin `UPDATE`, `DELETE` ni `TRUNCATE` en ninguna de las dos tablas (`fluvia_forbid_mutation()`), y `fluvia_app` solo tiene `SELECT` e `INSERT`.
- **Un plan nuevo es dinero nuevo**: `installment_plans_flow_guard` (`BEFORE INSERT`) aplica el kill switch de 0068 (`FV451`) y el comercio congelado de 0069 (`FV453`).

Fuera de alcance, a propósito: pagos y conversión (tasa, fecha y fuente por cuota: #94), FSM de cuota, mora e interés (BNPL-01, #95), acreedor del plan (#82), ledger, outbox y API pública. Servicio: `InstallmentPlanService` en `@fluvia/payments-core` (plano interno).

## Convenciones para toda migración futura

Ver `data-model.md` §2. Además: migraciones expand-and-contract (nunca destructivas automáticas), dry-run en CI contra base con datos, y toda tabla nueva declara en el PR su clasificación de datos y si es tenant-scoped (RLS) o global.

### `installment_charges` (0083, #94)

Une una cuota con cada `payment_intent` que la cobra. **No guarda montos**: lo pagado
se deriva del intent (`amount_captured − amount_refunded`) y la tasa es la que el
intent fijó al crearse (0073). Reglas del motor:

- un intent pertenece como máximo a una cuota, y nace en `created`;
- el intent está en la moneda del contrato y se liquida en la moneda de pago de la
  cuota; sin tasa registrada no entra un cobro en otra moneda;
- los cobros vivos de una cuota no superan su monto (`FV461`), bajo lock de la cuota;
- el vínculo es inmutable. Un pago fallido o devuelto libera su cupo.

El ledger registra solo la moneda del cobro; el lado de la moneda de pago vive en el
intent. La conciliación compara la liquidación pactada, si existe (0082).

### Integridad de cobro (0085)

- `payment_intents_inactive_link_guard`: ningún cobro **arranca** (`requires_confirmation → processing`) sobre un link deshabilitado, aunque su checkout se abriera antes (`FLUVIA_LINK_INACTIVE` → `payment_link_inactive`, 409). Un cobro ya enviado al proveedor sigue su curso.
- Cuenta del restaurante: cada fracción viva ocupa su importe **menos lo devuelto** (`payment_intents.amount_refunded`). La cuenta pasa a `paid` solo cuando lo cobrado y no devuelto suma el total; lo devuelto se puede volver a cobrar o, si no se va a recobrar, el personal cierra la cuenta con su motivo (`POST …/dining/bills/:id/close-refunded`, evento `bill_closed_refunded`).
- `sweep_checkout_sessions()`: una sesión no vence con el cobro en curso, y un cobro ya devuelto la completa. Bloquea también el intent, para decidir con su estado vigente.
- Aplicar en ventana de mantenimiento: crea un índice sobre `payment_attempts` sin `CONCURRENTLY`.
- `list_tenants_with_uncertain_payments()` incluye los `submitted` de más de 30 minutos (última consulta hace más de 15): un webhook perdido ya no deja el cobro sin cerrar.

### Contradicciones del proveedor y disputas (0086)

- `operational_cases` admite `provider_conflict` (`subject_type` + `subject_id`): el proveedor informa lo contrario de lo registrado (`failed_then_succeeded`, `paid_then_failed`, `won_then_lost`…), otro cargo por el mismo intento (`second_charge_reference`) una disputa sobre un cobro ya devuelto (`dispute_exceeds_charge`) o sobre uno que Fluvia no tiene por cobrado (`dispute_charge_mismatch`, queda sin vincular). Uno por recurso y contradicción; **no mueve dinero**.
- `disputes.payment_intent_id`: el cobro disputado, cuando el banco lo identifica. Lo abierto, en revisión o perdido ocupa cupo de devolución (`fluvia_refund_live_reservation_guard`); una disputa ganada lo libera. Una devolución pedida antes de la disputa y aún sin enviar se cancela (`charge_disputed`).
- `sweep_settlement_reports()` concilia un reporte cuando lleva 15 minutos sin líneas nuevas, o un día si no llegó ninguna, contados como pronto desde el cierre del periodo. `POST …/reconcile` sigue cerrándolo al momento.
- Una línea de liquidación repetida con otros datos se rechaza (`settlement_line_conflict`, 409).

### `credit_plans.interest_bps` (0084, #95)

El interés de un plan del programa de crédito pasa por el guard de cargos al cliente
(0077), como toda columna de cargo. El programa no tiene país, así que el guard recibe
`NULL` y falla cerrado: solo entra `0`; cualquier interés se rechaza con `FV456`.
