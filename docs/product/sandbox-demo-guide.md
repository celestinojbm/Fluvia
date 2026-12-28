# Guía de demo del sandbox

Estado: `Activo` · Uso interno · **SANDBOX — dinero simulado.** Nada de esto mueve dinero real ni contacta a un proveedor.

Recorre el producto desde una cuenta vacía hasta la auditoría, en local. El mismo recorrido corre en CI contra la API (`apps/api/test/demo-journey-smoke.test.ts`): si un paso se rompe, ese test falla.

## 1. Arranque

Hace falta Node 22, pnpm, PostgreSQL 16 y Redis 7.

```bash
pnpm install
docker compose up -d postgres redis
pnpm migrate
```

Después, un terminal por proceso:

```bash
CHECKOUT_BASE_URL=http://127.0.0.1:3100 pnpm --filter @fluvia/api start
```

```bash
pnpm --filter @fluvia/worker start
```

```bash
pnpm --filter @fluvia/checkout dev
```

```bash
pnpm --filter @fluvia/dashboard dev
```

Tres detalles que hacen fallar la demo:

- **Abre el panel en `http://localhost:3200`, no en `127.0.0.1`.** El control CSRF compara el origen exacto y con `127.0.0.1` rechaza todos los formularios.
- **Sin `CHECKOUT_BASE_URL`** los payment links apuntan a `checkout.fluvia.local`, que no existe.
- **Sin el worker** no se aplica nada de lo que hace el banco ni salen webhooks.

Abre cada pantalla una vez antes de enseñarla: `next dev` compila la primera visita y tarda unos segundos. También reescribe `next-env.d.ts` y `tsconfig.json` de ambas apps; no subas esos cambios.

Opcional, para ver llegar los webhooks, en otro terminal:

```bash
node -e 'require("http").createServer((q,r)=>{console.log(q.headers["fluvia-topic"]);q.resume();r.writeHead(204).end()}).listen(4000,"127.0.0.1")'
```

## 2. Quién hace de banco

`pnpm demo` hace lo que en la vida real haría alguien de fuera: el banco o el proveedor. Solo funciona en local/test y contra una API y una base de datos en loopback.

| Comando | Qué simula |
|---|---|
| `pnpm demo pse --org <org> --payment <id> --result succeeded` | El banco confirma un PSE (`failed` para rechazarlo) |
| `pnpm demo release --org <org>` | Se liquida al comercio: lo pendiente pasa a disponible |
| `pnpm demo settle-cash --org <org> --amount <n>` | El proveedor ingresa dinero en la caja de Fluvia |
| `pnpm demo dispute-open --org <org> --amount <n>` | El banco abre una disputa |
| `pnpm demo dispute-resolve --org <org> --dispute <id> --result won` | El banco la resuelve (`lost` para perderla) |
| `pnpm demo settlement-report --org <org>` | Llega el informe del proveedor, con una línea que Fluvia no conoce |

- `<org>` está en la URL del panel: `localhost:3200/o/<org>`.
- Los importes van en **unidades menores**, igual que en los formularios del panel.
- Con más de un comercio en la organización, añade `--merchant <id>`.

## 3. Recorrido

| # | Dónde | Qué hacer | Qué se ve |
|---|---|---|---|
| 1 | `/signup` | Crea la cuenta e inicia sesión | El email se verifica solo |
| 2 | Crear tu organización | Organización y comercio (CO, COP, empresa privada) | El panel de la organización |
| 3 | Endpoints | Crea uno a `http://127.0.0.1:4000/webhook`, sin eventos (= todos) | Pide la contraseña; el secreto se muestra una vez |
| 4 | API keys | Crea una con `read` y `payments:write`. **Copia el secreto** | Se muestra una vez |
| 5 | Payment links | Crea uno de `5000` y abre su URL | El checkout alojado |
| 6 | Checkout | Abre la URL tres veces: tarjeta aprobada, rechazada y PSE | Completado, rechazado y procesándose |
| 7 | Terminal | `pnpm demo pse …` con el ID del pago en `processing` | A los pocos segundos, `succeeded` |
| 8 | Terminal | `pnpm demo release …` | `disponible ahora: 9800` (dos cobros menos el 2 %) |
| 9 | Detalle del pago aprobado | Reembolso de `1000` | `succeeded` en Reembolsos |
| 10 | Terminal y Disputas | `dispute-open` de `2000`; en el detalle, «Responder con evidencia»; `dispute-resolve … won` | `open` → `under_review` → `won` |
| 11 | Terminal y Payouts | `settle-cash` de `3000` y el payout de abajo | `paid` |
| 12 | Terminal, Conciliación y Casos | `settlement-report`; abre el caso y propón un ajuste | 2 cuadran, 1 sin registro; un caso crítico |
| 13 | El mismo caso | Intenta aprobar tu propio ajuste | **Lo rechaza**: exige a una segunda persona |
| 14 | Webhooks y Eventos | Revisa las entregas y la auditoría | Todo en `delivered`; links, reembolso y ajuste con su autor |

El ID completo del pago, de la disputa y del comercio está en la pantalla de detalle o en su URL.

El payout del paso 11 se crea por API, porque el panel no tiene formulario:

```bash
curl -X POST http://127.0.0.1:3000/v1/payouts \
  -H "authorization: Bearer <api key>" -H "idempotency-key: demo-payout-1" \
  -H "content-type: application/json" \
  -d '{"merchant_id":"<comercio>","amount":3000,"currency":"COP"}'
```

Para cerrar, comprueba que el ledger sigue cuadrado (requiere `psql`). Debe responder `FLUVIA_INVARIANTS_OK`:

```bash
psql postgres://postgres:postgres@127.0.0.1:5432/fluvia -v ON_ERROR_STOP=1 -f scripts/verify-ledger-invariants.sql
```

Para repetir la demo desde cero, registra otra cuenta: cada organización está aislada de las demás.

## 4. Lo que no se puede prometer

Son huecos reales del producto. Si alguien pregunta, esta es la respuesta.

- **La liquidación no existe como proceso.** Nada en el producto pasa los fondos de pendiente a disponible ni ingresa dinero en caja; lo hace `pnpm demo`. Sin `release`, un reembolso se cancela con `insufficient_merchant_balance`. Sin `settle-cash`, un payout se queda en `in_transit`.
- **Lo que pasa a caja deja de respaldar reembolsos.** Salen de `provider.clearing`, la misma cuenta que vacía `settle-cash`. No ingreses más de lo que vayas a pagar.
- **No hay invitaciones de miembros.** Por eso el paso 13 solo enseña el rechazo. La aprobación por otra persona sí funciona y la cubre el smoke, que da de alta al segundo miembro por SQL.
- **La auditoría no lo registra todo.** Responder a una disputa (paso 10) y crear un payout (paso 11) no dejan evento. No digas que «todo queda auditado».
- **No hay formulario de payouts ni de carga de informes** en el panel.
- **No hay proveedor real.** Los métodos de pago son del MockProvider.
