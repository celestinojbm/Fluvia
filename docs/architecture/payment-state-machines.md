# Máquinas de estado de pagos

Estado: Activo · Fase: 0 · Este documento debe mapear EXACTAMENTE con el código (`packages/payments-core/src/fsm/*`); todo PR que toque una FSM actualiza ambos.

> **Estado de implementación (2026-07-05, F3-08): FSMs de intent/attempt/refund IMPLEMENTADAS Y HECHAS CUMPLIR EN EL MOTOR** en `@fluvia/payments-core` (mapas declarativos) y en la base (tablas `payment_intent_transitions`/`payment_attempt_transitions` de la migración 0017; `refund_transitions` de la 0020) con triggers de validación. Un meta-test exige igualdad exacta entre los mermaid de este doc, los mapas TS y las tablas de la base, y prueba la matriz completa de transiciones ilegales con SQL de superusuario (144 intent + 64 attempt + 25 refund pares). Refunds end-to-end operativos (F3-08): asiento compensatorio por la vía normativa, con webhooks `refund.*` al comercio. Checkout, providers reales y disputas siguen sin construir.

## 1. Payment Intent

Estados: `created`, `requires_payment_method`, `requires_confirmation`, `requires_action`, `processing`, `authorized`, `partially_captured`, `succeeded`, `failed`, `canceled`, `partially_refunded`, `refunded`.

```mermaid
stateDiagram-v2
    [*] --> created
    created --> requires_payment_method
    created --> canceled
    requires_payment_method --> requires_confirmation : método tokenizado
    requires_payment_method --> canceled
    requires_confirmation --> processing : confirm
    requires_confirmation --> canceled
    requires_action --> processing : acción completada
    requires_action --> failed : acción expirada
    processing --> requires_action : 3DS/redirect requerido
    processing --> authorized : auth-only
    processing --> succeeded : captura directa OK
    processing --> failed
    authorized --> partially_captured : captura parcial
    authorized --> succeeded : captura total
    authorized --> canceled : void/expiración
    partially_captured --> succeeded : captura final
    succeeded --> partially_refunded
    partially_refunded --> refunded
    partially_refunded --> partially_refunded : refund parcial adicional
    succeeded --> refunded : refund total
```

**Restricción por política, no por estado (0047).** Para intents de una venta POS de cobro único (`single_charge_link_id` no nulo) el motor añade, sobre este mapa, una regla del trigger `fluvia_single_charge_release_guard`: un intent que ya retiene la venta (todo estado salvo `created`/`requires_*`/`failed`/`canceled`, p. ej. `authorized`) **no puede pasar a `canceled`** mientras no exista anulación verificada del proveedor, y **solo pasa a `failed`** con un rechazo resuelto del proveedor (attempt `failed` y ningún attempt vivo o cobrado). El mapa de transiciones no cambia (los links multiuso conservan `authorized --> canceled`), por eso doc ↔ TS ↔ DDL siguen idénticos.

Terminales: `failed`, `canceled`, `refunded`. Nota: `failed` del intent es terminal; el **reintento** se modela creando un nuevo attempt desde `requires_confirmation`/`processing` según método — el intent solo pasa a `failed` cuando la política de reintentos se agota o el fallo es definitivo.

## 2. Payment Attempt (uno por intento real contra el proveedor)

Estados: `created`, `submitting`, `submitted`, `requires_action`, `indeterminate`, `succeeded`, `failed`, `expired`.

```mermaid
stateDiagram-v2
    [*] --> created
    created --> submitting
    created --> expired
    submitting --> submitted : aceptado async
    submitting --> requires_action : 3DS/redirect
    submitting --> succeeded : aprobación síncrona
    submitting --> failed : rechazo síncrono
    submitting --> indeterminate : timeout ambiguo
    submitted --> succeeded
    submitted --> failed
    submitted --> indeterminate
    submitted --> expired
    requires_action --> submitted : acción completada
    requires_action --> expired : acción no completada
    indeterminate --> succeeded : resolución verificada
    indeterminate --> failed : resolución verificada
```

Terminales: `succeeded`, `failed`, `expired`. Transiciones clave: `submitting → indeterminate` en timeout ambiguo (V4 §23); `indeterminate → succeeded|failed` solo por consulta al proveedor, webhook o conciliación — nunca por asunción. `indeterminate` genera alerta si envejece más del umbral (Nivel C).

## 3. Refund

Estados: `created`, `processing`, `indeterminate`, `succeeded`, `failed`, `canceled` (si el proveedor lo permite).

```mermaid
stateDiagram-v2
    [*] --> created
    created --> processing
    created --> canceled : antes de enviarse
    processing --> succeeded
    processing --> failed
    processing --> indeterminate : desenlace desconocido (throw/timeout/pending)
    indeterminate --> succeeded : resolución verificada
    indeterminate --> failed : resolución verificada
```

Invariantes: `Σ refunds no-fallidos ≤ monto capturado` (servicio + property test); todo `succeeded` publica asiento compensatorio en la misma unidad de consistencia; idempotencia por `(tenant, refund idempotency key)`. `indeterminate` (V4 §23, igual que attempts): tras llamar al proveedor con desenlace desconocido (throw/timeout) o aceptación asíncrona (`pending`), la reserva contable queda RETENIDA y SOLO una fuente verificada — webhook, consulta o conciliación — lo cierra (`resolveFromProvider`); jamás por asunción ni re-envío.

## 4. Dispute (F4-08 — recurso gestionado, money clawed back)

Estados: `open`, `under_review`, `won`, `lost`.

```mermaid
stateDiagram-v2
    [*] --> open
    open --> under_review : evidencia enviada (sin mover dinero)
    open --> won : resolución verificada (banco)
    open --> lost : resolución verificada (banco)
    under_review --> won : resolución verificada
    under_review --> lost : resolución verificada
```

La disputa la INICIA el banco (relación N:1 con el pago; no muta la FSM del intent). Al ABRIR se aparta el monto disputado del disponible del comercio a `dispute.reserve` (`openDispute`: `merchant.available → dispute.reserve`, guard AUD-P1-010 — no se puede pagar ni disputar dos veces el mismo dinero; en sandbox v1 exige disponible suficiente, `InsufficientDisputeBalanceError`; el saldo deudor es decisión mayor futura). `under_review` cubre la fase de evidencia (cambio de estado puro). El desenlace llega SIEMPRE de fuente verificada (el banco vía webhook — slice posterior), jamás por asunción (V4 §23): `won` (`winDispute`: `dispute.reserve → merchant.available`, el comercio recupera lo apartado) o `lost` (`loseDispute`: `dispute.reserve → provider.clearing`, el dinero se va de vuelta vía el proveedor, como un refund forzado). No hay `indeterminate` porque la disputa no hace una llamada saliente cuyo resultado se desconozca (nos lo empujan). Terminales: `won`, `lost`. Un desenlace posterior contrario no reabre la disputa ni mueve dinero: abre un caso `provider_conflict` (0086), igual que en cobros, devoluciones y payouts. FSM hecha cumplir EN el motor (migración 0036). Disputas públicas/reales bloqueadas hasta los gates aplicables (Nivel A); F4-08a es el motor contable + FSM en sandbox.

## 5. Checkout Session

Estados: `open`, `completed`, `expired`.

```mermaid
stateDiagram-v2
    [*] --> open
    open --> completed : intent cobrado
    open --> expired : TTL vencido sin cobro en curso
```

`completed` cuando el payment intent asociado se cobra (también si luego se devuelve); `expired` por TTL (Nivel C, default 24 h), pero nunca con el cobro en curso (`processing`, `requires_action`, `authorized`, `partially_captured`): anunciar `checkout_session.expired` de un pago que después se confirma haría que el comercio soltara un pedido cobrado (0085). Un comprador que cancela se redirige a `cancel_url` pero la sesión sigue `open` hasta expirar (puede reintentar) — no hay estado `canceled` explícito. Protección de doble submit: la confirmación es idempotente por sesión. Terminales: `completed`, `expired`. FSM hecha cumplir EN el motor (migración 0022); el disparo de completed/expired y sus eventos `checkout_session.*` llegan con el flujo alojado (F3-05c).

## 6. Payout (F4-07 — recurso gestionado, money out)

Estados: `requested`, `in_transit`, `paid`, `failed`, `indeterminate`.

```mermaid
stateDiagram-v2
    [*] --> requested
    requested --> in_transit : emitPayout (available → in_transit)
    requested --> failed : sin disponible o kill switch activo (nunca se envió al banco)
    in_transit --> paid : settlePayout (in_transit → platform.cash)
    in_transit --> failed : failPayout (rebote; fondos de vuelta)
    in_transit --> indeterminate : desenlace desconocido (throw/timeout/pending)
    indeterminate --> paid : resolución verificada
    indeterminate --> failed : resolución verificada
```

Sobre las primitivas contables de F4-05b (`emitPayout`/`settlePayout`/`failPayout`, `payout.in_transit` credit-normal). `requested → failed` cubre la carrera donde el disponible se drenó entre la validación y el emit, y el kill switch (#91, 0068: el motor corta `requested → in_transit`; `failure_code = 'flow_suspended'`) — en ambos casos desenlace CONOCIDO, el banco jamás fue contactado. `indeterminate` (V4 §23, igual que attempts/refunds): tras llamar al banco el desenlace es DESCONOCIDO (throw/timeout o aceptación asíncrona `pending`); los fondos quedan RETENIDOS en tránsito y SOLO una fuente verificada — webhook, consulta o conciliación — lo cierra (jamás por asunción). Terminales: `paid`, `failed`. FSM hecha cumplir EN el motor (migración 0033). Un payout atascado en `in_transit` más allá del lease (5 min) — el proceso murió entre el emit y el registro del desenlace del banco — lo barre `sweep_payouts()` (0034, F4-07c) a `indeterminate`, con los fondos retenidos en tránsito y auditoría atómica; el `PayoutsWatchdog` del worker lo invoca en intervalo, expone métricas y ALERTA ante indeterminados envejecidos + `requested` atascados. Payouts públicos/reales siguen bloqueados hasta los gates aplicables (Nivel A); F4-07a/b/c son el motor + API + robustez en sandbox. Settlement (el lado de conciliación: `open → closing → settled`) es un concepto interno del reporte de liquidación, no una FSM materializada.

## 7. Implementación normativa

- Cada FSM es una tabla de transiciones **declarativa** (`Record<Estado, Estado[]>`) exportada por el paquete de dominio; los tests recorren la matriz completa (permitidas pasan, el resto lanza `InvalidStateTransitionError`).
- Transición = función del servicio de dominio: `FOR UPDATE` + guard de `version`, evento outbox y auditoría en la misma transacción.
- Los diagramas de este documento se regeneran desde la tabla de transiciones (script en F3) para impedir divergencia doc/código.
