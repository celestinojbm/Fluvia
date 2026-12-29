# Runbook — Comercios estatales, sanciones SDN y congelación (#92, #90)

Estado: Activo · Migraciones `0069_merchant_state_block_and_freeze.sql` y `0071_sanctions_screening.sql` · CLI `merchant-risk` (`@fluvia/identity`).

**Contexto.** Hasta que haya dictamen de sanciones (#82, borrador `docs/legal/RIESGOS-VE.md` §1; ese archivo aún no está en el repo), Fluvia **no da de alta** comercios del Gobierno de Venezuela ni con participación estatal (PDVSA incluida). Además, desde 0069 `merchants.status = 'frozen'` se hace cumplir en el **motor**: antes existía pero ningún servicio lo leía, así que un comercio "congelado" seguía cobrando.

**Decisión de producto (Celestino, PR #108).** La declaración de que el comercio **no** pertenece al Gobierno de Venezuela ni a PDVSA es **obligatoria en la API** al crear un comercio (`stateAffiliation` sin default): si falta, `400 validation_error`; si es `government`/`state_owned` (o el nombre está en la lista), `403 merchant_onboarding_blocked`. Los comercios **ya existentes** sin declaración **no se congelan ni se suspenden de golpe**. La migración los marca como `affiliation_declaration_status = 'pending_review'` (columna generada, consultable; el `status` no cambia). Después del deploy, Legal decide caso por caso (`screen --include-undeclared` y, si corresponde, `freeze`).

## Qué hace el motor (no depende de que el servicio se acuerde)

| Pieza | Dónde | Efecto | API |
| --- | --- | --- | --- |
| Afiliación declarada (`none` / `government` / `state_owned`) | `merchants.state_affiliation` | `government`/`state_owned` no pueden estar **activos**: alta, reactivación o re-declaración fallan (SQLSTATE `FV452`). `NULL` = comercio legado sin declarar | `403 merchant_onboarding_blocked` (alta nueva); `400` si falta el campo |
| Pendiente de declaración o revisión | `merchants.affiliation_declaration_status` | Columna generada: `pending_review` si `state_affiliation IS NULL`, `declared` si ya hay valor. Consultable (`WHERE affiliation_declaration_status = 'pending_review'`). **No congela ni suspende.** | — (flag de triage; Legal decide después del deploy) |
| Lista de nombres | `merchant_name_denylist` | Alta o renombrado cuyo nombre normalizado (sin tildes ni signos, siglas juntas: `P.D.V.S.A.` → `pdvsa`) contiene un patrón activo **por palabras completas** → `FV452` | `403 merchant_onboarding_blocked` |
| Congelación | `merchants.status = 'frozen'` | Sin `payment_intents`, `payment_attempts` ni `payouts` nuevos, y sin **emitir** payouts `requested` (`FV453`). Un payout pedido antes falla con `failure_code = merchant_frozen` (no queda atascado para el redriver) | `403 merchant_frozen` |
| Columnas protegidas | trigger `merchants_state_guard` | Los roles `fluvia_*` no pueden cambiar `status`, `state_affiliation`, `country` ni `tenant_id` (`42501`): un comercio no se descongela ni se "muda" de país solo | — |
| RIF del comercio VE (#86) | `merchants.tax_id`, trigger `merchants_tax_id_guard` (0072) | Obligatorio en el **alta** de un comercio `VE` (`FV455`); dígito verificador comprobado por un `CHECK` (`23514`); solo en comercios `VE`. Los roles `fluvia_*` no pueden cambiarlo (`42501`) | `400 validation_error` (falta o no cuadra) |
| RIF `G` (ente gubernamental) | trigger `merchants_tax_id_guard` | Un comercio con RIF `G` no puede estar **activo**: alta, reactivación o cambio de RIF fallan con `FV452`, **declare lo que declare** en `state_affiliation` | `403 merchant_onboarding_blocked` |

**No se corta**, a propósito (igual que el kill switch de #91): lo ya en vuelo (webhooks, conciliación, fase 2 de un attempt ya enviado) y los **refunds** — devolver el dinero es la salida ordenada.

La API no dice **cuál** regla bloqueó ni el patrón: puede ser sensible (sanciones).

La declaración la exige `POST /v1/organizations/:orgId/merchants` y `…/onboarding/merchant` (campo `stateAffiliation`, sin valor por defecto) y queda en la auditoría `merchant.created` como evidencia.

## Columnas protegidas: aprovisionamiento en cloud (0074)

**Esta sección reemplaza la fila «Columnas protegidas» de la tabla de arriba**, que describe 0069. Desde 0074 esa regla la aplica el trigger `merchants_protected_columns_guard` (no `merchants_state_guard`) y bloquea a **cualquier** rol sin los privilegios del dueño de `merchants`, no solo a los `fluvia_*`: mismo `42501 FLUVIA_MERCHANT_PROTECTED`.

El guard de columnas protegidas decide por **privilegio**, no por nombre de login. Hasta 0074 solo reconocía los logins llamados exactamente `fluvia_app`, `fluvia_worker`, etc. Un login con otro nombre que heredaba de `fluvia_app` (p. ej. `fluvia_app_prod`, o uno por servicio) podía descongelar su comercio o sacarlo de VE. Consecuencias al desplegar:

- Los logins de runtime pueden llamarse como sea y heredar de `fluvia_app`: siguen bloqueados.
- El login de `ADMIN_DATABASE_URL` tiene que ser el **dueño** de las tablas o heredar sus privilegios (`GRANT <dueño> TO <login_admin>`, con `INHERIT`). Si no, `freeze`/`unfreeze` y cualquier cambio de país fallan con `42501 FLUVIA_MERCHANT_PROTECTED`. Comprobación: `SELECT pg_has_role(current_user, relowner, 'USAGE') FROM pg_class WHERE oid = 'merchants'::regclass;` con ese login debe dar `true`.
- Ningún rol de runtime debe heredar del dueño: tendría DDL sobre las tablas y podría desactivar el trigger. Un meta-test lo comprueba para los seis roles `fluvia_*`.
- `SET ROLE fluvia_app` desde el login admin escribe **como runtime** y queda bloqueado. Es lo correcto.

Columnas que protege `merchants_protected_columns_guard`, por migración (todas con `42501 FLUVIA_MERCHANT_PROTECTED` si el rol no tiene los privilegios del dueño):

| Migración | Columnas | Qué cierra |
| --- | --- | --- |
| `0074_merchant_protected_columns_by_privilege.sql` | `status`, `state_affiliation`, `country`, `tenant_id` | La regla por nombre de login de 0069 (`session_user IN (…)`) |
| `0075_merchant_tax_id_protected_by_privilege.sql` | `tax_id` (RIF, #86) | El mismo hueco en el guard del RIF de 0072 (#115): un login que hereda de `fluvia_app`, o `SET ROLE fluvia_app` desde otro login, podía cambiar o quitar el RIF (p. ej. pasar de `G` a `J` para esquivar `FV452`). Compara la columna por nombre, así que da igual que 0072 se aplique antes o después. Lo demás del RIF (obligatorio en el alta VE `FV455`, `CHECK` del dígito, `G` activo `FV452`) sigue en 0072 |

## Comandos (plano de plataforma)

Corren con el pool **admin**. Toda escritura exige `--reason` y `--actor` (uuid del operador) y deja un `platform.operation` de riesgo alto en la misma transacción.

```bash
pnpm --filter @fluvia/identity run merchant-risk -- screen
```

Lista los comercios **activos** declarados estatales o con nombre en la lista. Con `--include-undeclared` añade los legados sin declaración (`affiliation_declaration_status = 'pending_review'`, anteriores a 0069). Solo lee: no congela nada. Equivale a consultar `WHERE affiliation_declaration_status = 'pending_review' AND status = 'active' AND deleted_at IS NULL`.

```bash
pnpm --filter @fluvia/identity run merchant-risk -- freeze --merchant <uuid> --actor <uuid-operador> --reason "Filial de PDVSA según registro mercantil (#92)"
```

```bash
pnpm --filter @fluvia/identity run merchant-risk -- unfreeze --merchant <uuid> --actor <uuid-operador> --reason "Falso positivo revisado por Legal 2026-12-01"
```

```bash
pnpm --filter @fluvia/identity run merchant-risk -- denylist-add --pattern "Corporación Venezolana de Guayana" --actor <uuid-operador> --reason "Legal 2026-12-01"
```

```bash
pnpm --filter @fluvia/identity run merchant-risk -- denylist-retire --id <uuid> --actor <uuid-operador> --reason "Falso positivo"
```

`denylist-list [--include-retired]` y `show --merchant <uuid>` son de solo lectura.

## Procedimientos

### A. Triage después de desplegar 0069 (una vez) y tras cada alta en la lista

**No congelar en masa** a los comercios `pending_review`. Siguen operando hasta que Legal decida, caso por caso.

1. `screen` → revisar cada fila con Legal (estatales declarados o nombre en la lista).
2. Estatal confirmado → `freeze` con la evidencia en `--reason`.
3. Falso positivo por nombre → `denylist-retire` del patrón **solo si Legal lo aprueba**; si el patrón es correcto pero el comercio no es estatal, se deja activo (el guard solo actúa al renombrar o reactivar).
4. `screen --include-undeclared` (o `SELECT id, name, country, status FROM merchants WHERE affiliation_declaration_status = 'pending_review' AND deleted_at IS NULL`) → pedir la declaración a los legados (hoy por soporte; la corrección la hace plataforma con el comercio **congelado**, ver C). Legal decide uno a uno si además hay que congelar.

### B. Un cliente reporta `403 merchant_onboarding_blocked`

1. No le digas qué regla saltó. Pide razón social y documento.
2. Si es privado y el nombre coincide con un patrón (falso positivo), escala a Legal; la salida es retirar o afinar el patrón (`denylist-retire` + `denylist-add` más específico).
3. Si declaró por error `government`/`state_owned`: puede volver a enviar el alta con `none` (no quedó ninguna fila).

### C. Corregir la declaración de un comercio existente

Solo plataforma (pool admin), y con el comercio **congelado** (con él activo, declarar `government`/`state_owned` falla por diseño):

1. `freeze` con razón.
2. `UPDATE merchants SET state_affiliation = '<valor>' WHERE id = '<uuid>'` en una sesión admin, dejando nota en el caso.
3. Si quedó `none`, `unfreeze`; si quedó estatal, permanece congelado hasta el dictamen.

### D. Levantar el bloqueo tras el dictamen

No es un flag operativo: hace falta una **migración nueva** que cambie el guard (`fluvia_merchant_state_guard`), revisada como decisión de producto y legal. Hasta entonces `unfreeze` de un comercio estatal falla siempre.

### E. Alertas del watchdog (migración 0070)

El worker corre `sweep_merchant_risk()` cada `MERCHANT_RISK_WATCHDOG_INTERVAL_MS` (5 min por defecto; `MERCHANT_RISK_WATCHDOG_ENABLED=false` lo apaga) y expone tres gauges. **No congela nada**: solo cuenta. La función devuelve números, nunca nombres ni patrones; el detalle se saca con el CLI.

| Gauge | Alerta (`observability.md` §4) | Qué hacer |
| --- | --- | --- |
| `fluvia_merchants_denylisted_active` | `> 0` · ALTA | Un comercio **activo** coincide con la denylist. Pasa cuando el comercio se dio de alta antes de 0069 o antes de un `denylist-add`: el guard no re-evalúa a los ya activos. `screen` → Legal → `freeze` (o `kill-switch engage --scope merchant` si hace falta cortar ya y Legal aún no decidió) **o** `denylist-retire` si el patrón es un falso positivo. Log del worker: `ACTIVE MERCHANTS MATCH THE STATE DENYLIST` en cada corrida. |
| `fluvia_merchants_pending_review_total` | `delta(…[1h]) > 0` · ALTA | Apareció un comercio **nuevo** sin declaración. La API lo impide (`400` si falta `stateAffiliation`), así que alguien creó la fila por otro camino: seed, SQL en una sesión admin o una regresión del endpoint. Localízalo (`SELECT id, tenant_id, name, created_at FROM merchants WHERE state_affiliation IS NULL ORDER BY created_at DESC LIMIT 10`), averigua el camino y corrige la declaración con el procedimiento C. Log del worker: `NEW merchant without state-affiliation declaration` (compara el total corrida a corrida, así que un `unfreeze` de un legado no lo dispara). Límite: si en la misma hora entra uno nuevo y Legal declara uno viejo, el `delta` queda en 0; el log del worker lo registra salvo que ambos caigan dentro de la misma corrida (5 min). |
| `fluvia_merchants_pending_review` | `min_over_time(…[7d]) > 0` · MEDIA | La cola de legados (#108) lleva una semana sin vaciarse. Es un **ticket para Legal**, no una página: estos comercios siguen cobrando por decisión de producto. `screen --include-undeclared` da la lista; se resuelve con A.4 y C. **No congelar en masa.** El worker lo registra como `info` solo cuando el número cambia. |

`fluvia_merchants_pending_review_total` incluye a los congelados; la diferencia con `fluvia_merchants_pending_review` son los que ya no pueden cobrar pero siguen sin declarar.

**Falla cerrado.** `merchants` tiene `FORCE RLS`: si el dueño de `sweep_merchant_risk()` no se salta RLS (en cloud, un rol owner sin `BYPASSRLS`), la función **lanza** `FLUVIA_MERCHANT_RISK_SWEEP_BLIND` en vez de devolver 0. En el worker se ve como `merchant risk watchdog run failed` en cada corrida y los gauges dejan de actualizarse. Un 0 en estos gauges significa sano; un error significa que el watchdog está ciego. Se arregla dando `BYPASSRLS` al dueño de la función o cambiando el dueño (`ALTER FUNCTION sweep_merchant_risk() OWNER TO …`).

**El watchdog dejó de correr** (alerta «Watchdog de riesgo sin corrida correcta», follow-up de #110). Si el job no corre, los tres gauges se quedan con su último valor y sus alertas no pueden saltar. El worker expone `fluvia_worker_job_last_success_timestamp_seconds{task="merchant_risk"}` y la alerta salta cuando envejece más de 3 intervalos (15 min con el default). Al arrancar arranca en la hora del boot, así que un worker que nunca logra una corrida correcta también alerta.

1. `fluvia_worker_job_runs_total{task="merchant_risk",result="error"}` sube → la corrida falla. El log dice `merchant risk watchdog run failed` con la causa. `FLUVIA_MERCHANT_RISK_SWEEP_BLIND` se arregla como arriba; un error de conexión es de la BD, no del watchdog.
2. No sube ninguno de los dos contadores → una corrida está **colgada** (el job no lanza la siguiente mientras la anterior siga en vuelo, y no loguea nada) o el timer murió. Mirar consultas del rol `fluvia_worker` en `pg_stat_activity` sobre `sweep_merchant_risk()`; reiniciar el worker si no hay otra causa.
3. Verificar: tras la siguiente corrida correcta, `time() - fluvia_worker_job_last_success_timestamp_seconds{task="merchant_risk"}` vuelve a menos de un intervalo.

`fluvia_worker_job_enabled{task="merchant_risk"} == 0` significa `MERCHANT_RISK_WATCHDOG_ENABLED=false`. En producción eso es una alerta MEDIA: sin el job nadie ve la denylist ni las altas sin declaración.

## Verificación

- `show --merchant <uuid>` muestra `FROZEN`/`ACTIVE`, la afiliación y `declaration=pending_review|declared`.
- Un `POST /v1/payment_intents` del comercio congelado responde `403 merchant_frozen` y no crea filas; la `Idempotency-Key` sigue disponible para reintentar tras descongelar.
- Auditoría: `audit_events` con `action = 'platform.operation'`, `resource_id = <merchant>` y la razón (panel «Eventos», `audit-investigation.md`).

## F. Filtrado SDN de OFAC (#90, migración 0071)

**Qué hace.** Compara el nombre de cada comercio contra la lista SDN de OFAC (personas y entidades, con sus alias). Si coincide, el **motor**:

- **congela** el comercio en la misma transacción del alta o del renombrado (no rechaza el alta, a diferencia de la lista de #92);
- **registra** la coincidencia en `sanctions_screening_hits` (`open`), con el nombre listado, el nombre del comercio y la carga de la lista que coincidió;
- **impide descongelar** mientras haya una coincidencia `open` o `confirmed` (SQLSTATE `FV454`, `MerchantSanctionsHoldError`).

**Por qué congela en vez de rechazar.** Comparar solo nombres contra miles de entradas da falsos positivos. Un rechazo no deja rastro ni camino de revisión; un comercio congelado ya no puede cobrar ni recibir payouts (`FV453`) y Legal lo revisa.

**Regla de coincidencia.** Todas las palabras de la entrada SDN tienen que estar en el nombre del comercio, en cualquier orden. Antes se normalizan igual que en #92 (sin tildes ni signos, siglas juntas) y se quitan artículos y formas societarias (`de`, `la`, `S.A.`, `C.A.`, `LLC`…). Así, `MADURO MOROS, Nicolas` atrapa «Bodegón Nicolás Maduro Moros». Un nombre listado con menos de 4 letras comparables no se carga: coincidiría con medio padrón.

**El comercio no ve nada.** Ningún rol `fluvia_*` tiene acceso a las tablas de sanciones. La API muestra el comercio como `frozen`, sin el motivo.

### Cargar la lista

1. Descarga `SDN.CSV` y `ALT.CSV` («legacy CSV») de la web de OFAC (Sanctions List Service). El sandbox no tiene salida a internet: Fluvia **no** descarga la lista. La procedencia la certifica el operador y el SHA-256 de cada archivo queda en la carga.
2. **Simula primero** (`--dry-run`): hace la carga y el re-screening y lo deshace todo. Lista los comercios que se congelarían, sin límite y sin dejar rastro:

```bash
pnpm --filter @fluvia/identity run merchant-risk -- sanctions-import \
  --sdn ./SDN.CSV --alt ./ALT.CSV --published 2026-11-28 \
  --actor <uuid-operador> --reason "Simulación OFAC 2026-11-28" --dry-run
```

3. Carga y re-screening en **una sola transacción** auditada:

```bash
pnpm --filter @fluvia/identity run merchant-risk -- sanctions-import \
  --sdn ./SDN.CSV --alt ./ALT.CSV --published 2026-11-28 \
  --actor <uuid-operador> --reason "Publicación OFAC 2026-11-28"
```

La salida lista los comercios con coincidencias nuevas y los que quedaron `FROZEN`.

**Salvaguardas** (fallan sin tocar la lista vigente):

- un CSV que no tiene el formato de OFAC (columna, tipo o `alt_type` desconocidos, alias de una parte ausente…) falla con la línea exacta;
- menos de 1000 partes (`--min-parties`), o menos de la mitad de la lista vigente: un archivo truncado vaciaría la lista. Si la reducción es real, repite con `--allow-shrink`;
- `--published` tiene que ser una fecha real (`YYYY-MM-DD`);
- más de **20 comercios activos** congelados de golpe (`--max-freezes`). Con la SDN real, entradas como `TACO LLC`, `THE BASE`, `LOS ROJOS` o `AGUILAR AGUILAR Y CIA. LTDA.` quedan en **una sola palabra** comparable y atrapan a cualquier «Taquería Taco Loco» o «Ferretería Aguilar». Revisa la lista del `--dry-run` y, si los congelados son esperables, repite con `--max-freezes <n>`.

Estado de la última carga y de la cola: `sanctions-status`.

### Revisar coincidencias

```bash
pnpm --filter @fluvia/identity run merchant-risk -- sanctions-hits --status open
# Falso positivo (homónimo, otra persona/entidad):
pnpm --filter @fluvia/identity run merchant-risk -- sanctions-clear \
  --hit <uuid> --actor <uuid-operador> --reason "Homónimo: RIF distinto (Legal 2026-12-01)"
pnpm --filter @fluvia/identity run merchant-risk -- unfreeze \
  --merchant <uuid> --actor <uuid-operador> --reason "Coincidencia SDN descartada por Legal"
# Coincidencia real:
pnpm --filter @fluvia/identity run merchant-risk -- sanctions-confirm \
  --hit <uuid> --actor <uuid-operador> --reason "Es la entidad listada (ent_num 1234)"
```

- Una coincidencia se revisa **una vez**: `open` → `cleared` o `confirmed`. No se edita ni se borra.
- **Descartar no descongela.** Después hay que hacer `unfreeze`, que falla si al comercio le queda otra coincidencia abierta.
- **Lo descartado no reaparece** al recargar la lista: la clave es el `ent_num` de OFAC, que se mantiene entre publicaciones, más las palabras del nombre del comercio que Legal revisó.
- **Confirmada es definitiva.** El motor no deja activo el comercio. Si OFAC retira a la parte de la lista, levantar la retención exige una migración nueva: es una decisión explícita, no un flag operativo.
- Si el comercio se renombra, la coincidencia conserva el nombre que tenía al detectarla. **El descarte vale para ese nombre**: un renombrado cosmético (mayúsculas, tildes, `C.A.`) lo conserva; uno que cambia palabras y sigue coincidiendo (p. ej. al nombre listado exacto) congela de nuevo y abre otra coincidencia.

`sanctions-rescreen` repite la revisión sin recargar la lista (p. ej. para verificar). Es idempotente: no duplica coincidencias ni reabre las descartadas.

### Requisito de despliegue

Las funciones de sanciones y el pool admin necesitan un dueño que **se salte RLS**: superusuario en local, `BYPASSRLS` en cloud (`multi-tenancy.md` §4). Si no, fallan cerrado con `FLUVIA_SANCTIONS_SCREEN_BLIND` y no dejan descongelar. Sin esa protección verían 0 coincidencias y dejarían pasar a un comercio retenido.

### Límites (no cubiertos todavía)

- **Solo comercios.** No se filtran clientes ni socios: el cliente de cuotas necesita datos de KYC (#86) para que comparar nombres sirva de algo, y los socios aún no tienen modelo.
- **Sin regla del 50 % ni beneficiarios finales.** No hay datos de propiedad hasta el KYB (#86).
- **Sin coincidencia aproximada ni transliteración.** Una falta de ortografía o una grafía distinta (`Mohammed`/`Muhammad`) no coincide. Una letra suelta pegada a la forma societaria (`GRUPO X S.A.` → `xsa`) tampoco.
- **Solo la SDN.** No se cargan otras listas de OFAC (non-SDN) ni la ONU o la UE.
- **La carga es manual.** No hay job diario ni alerta de lista vieja. Se carga cada vez que OFAC publique un cambio.
- **Falsos positivos esperables.** Medido con la SDN real (17.717 partes, 37.709 nombres cargados): 1.277 nombres quedan en una sola palabra comparable, y hay alias de personas en dos palabras muy comunes (`DIAZ, Francisco`, `MORENO, Daniel`, `RODRIGUEZ, Antonio`). Un comercio con nombre de persona («Francisco Díaz Repuestos») o con una de esas palabras se congela y va a revisión. Por eso congela y no rechaza, y por eso el `--dry-run` y `--max-freezes`.
- **Plegado Unicode antes de comparar (solo #90).** Ancho completo (`ＣＯＮＶＩＡＳＡ`), diacríticos fuera del español (`ş`, `ł`, `ø`, `ß`) y homoglifos cirílicos/griegos comunes (`і`, `а`, `о`…) se pliegan a su letra latina (`fluvia_sanctions_fold`, 0071). No es la tabla completa de *confusables* de Unicode. La lista curada de #92 (0069) **no** tiene este plegado todavía.
- **Nombres sin letras latinas no se comparan.** «Газпром» o un nombre en árabe quedan sin palabras comparables y no coinciden con nada (lo mismo que la lista de #92).
- **Ventana de carrera.** Un alta que se confirma mientras corre una carga se compara con la lista anterior. La atrapa la siguiente carga o un `sanctions-rescreen`.

## Relación con el kill switch (#91, PR #104)

El kill switch corta por país, comercio, organización o proveedor con su propia tabla y SQLSTATE (`FV451`); la congelación es el **estado del comercio**. Son independientes y los dos se aplican en el motor: para una contención inmediata por país usa el kill switch; para un comercio concreto que no debe operar, congélalo. La tabla de decisión completa está en [`kill-switch.md`](./kill-switch.md#kill-switch-o-congelación-cuál-usar).

## RIF del comercio VE (#86, migración 0072)

**Qué es.** `merchants.tax_id` guarda el RIF en forma canónica, sin separadores: `J070133805` es `J-07013380-5`. Letras aceptadas: `V`, `E`, `J`, `P`, `G`. La `C` (consejos comunales) se rechaza hasta verificar su peso en el dígito verificador. El API acepta el RIF como lo escribe la gente (`j-7013380-5`) y lo guarda canónico; el motor vuelve a comprobar el dígito.

**Qué no es.** Un RIF bien formado **no está verificado**: puede no existir o ser de otra empresa. La verificación contra el SENIAT es KYB y depende del dictamen de Legal (#82). Tampoco es único: varias sucursales comparten RIF, y bloquear un RIF repetido entre organizaciones dejaría a un impostor «reservar» el RIF de un comercio legítimo.

### Comercios VE legados sin RIF

0072 no toca a los comercios `VE` creados antes: siguen cobrando sin RIF. Para listarlos:

```sql
SELECT id, tenant_id, name, status, created_at
FROM merchants
WHERE country = 'VE' AND tax_id IS NULL AND deleted_at IS NULL
ORDER BY created_at;
```

Para ponerle el RIF hace falta el pool **admin** (el comercio no puede hacerlo con su rol). **Todavía no hay un comando auditado** como `merchant-risk declare`: el `UPDATE` a mano no deja `platform.operation`. Hasta que exista, registra el cambio (quién, por qué, qué evidencia) en el ticket de Legal antes de ejecutarlo:

```sql
UPDATE merchants SET tax_id = 'J070133805', updated_at = now() WHERE id = '<merchant>';
```

- Si el `CHECK` falla (`23514`), el RIF está mal escrito o no está en forma canónica (mayúscula, sin guiones, 10 caracteres).
- Si falla con `FV452`, el RIF es `G`: es un ente de gobierno y el comercio no puede seguir activo. Congélalo (`merchant-risk freeze`) y escala a Legal.
- Quitar el RIF de un comercio `VE` falla con `FV455`. Si hay que corregirlo, se reemplaza por el correcto.

### Un cliente reporta `400` al dar de alta un comercio en Venezuela

`error.details` señala `taxId`: falta el RIF o el dígito verificador no cuadra. Pedirle el RIF tal como aparece en su comprobante del SENIAT, con el último dígito.

