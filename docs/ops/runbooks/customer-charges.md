# Runbook · Cargos al cliente por jurisdicción (mora, interés, comisiones)

**Disparador**: Legal emite (o revoca) un dictamen que autoriza cobrar al cliente mora, interés o una comisión en un país (BNPL-07, #82). **Nunca** antes de tener ese dictamen. **Sev**: no es un incidente; es una decisión regulatoria que el operador ejecuta.

**Qué es** (issue #95, migración `0077_customer_charge_policy.sql`): una política por **país** y **tipo de cargo** que hace cumplir el **motor** (PostgreSQL).

| Tipo           | Qué cubre                                                  |
| -------------- | ---------------------------------------------------------- |
| `late_fee`     | mora: recargo por pagar una cuota tarde                    |
| `interest`     | interés de financiamiento                                  |
| `customer_fee` | cualquier comisión o cargo adicional al cliente (pagador)  |

Reglas:

1. **Apagado por defecto.** Sin decisión registrada para (país, tipo), la tasa es 0. No hay un valor por defecto que se pueda olvidar cambiar.
2. **Sin dictamen no se enciende.** El motor rechaza (CHECK) una política encendida sin `legal_opinion_ref` o con tasa 0, aunque se intente por SQL directo con el rol admin.
3. **El motor decide.** `fluvia_assert_customer_charge_allowed(país, tipo, base, cargo)` rechaza con SQLSTATE `FV456` todo cargo > 0 sin política encendida o por encima de la tasa (`cargo ≤ ⌊base · bps / 10000⌋`: la tasa es un tope legal y se redondea **hacia abajo**; redondear hacia arriba cobraría por encima de lo autorizado en bases pequeñas). Toda tabla que cobre algo al cliente (las cuotas de BNPL-01 cuando existan) **debe** invocarlo desde su trigger; un meta-test de `packages/db/test/tenant-escape.test.ts` rompe CI si aparece una columna de mora, interés o recargo en una tabla sin ese trigger.
4. **Historial append-only.** Cada decisión es una fila nueva; la vigente es la última. No hay UPDATE, DELETE ni TRUNCATE. Cada decisión queda además en `audit_events` como `platform.operation` de riesgo alto.

Runtime (`fluvia_app`, `fluvia_worker`) **no** puede leer ni escribir la tabla. Solo ve la tasa vigente con `fluvia_customer_charge_rate_bps(país, tipo)` (en código: `readCustomerChargeRateBps`).

> Hoy ningún flujo del esquema cobra al cliente algo distinto del precio que fija el comercio. Este control existe **antes** del primer cargo para que ese cargo nazca sometido a él.

## Consultar

```bash
pnpm --filter @fluvia/payments-core run customer-charges -- show --country VE
pnpm --filter @fluvia/payments-core run customer-charges -- history --country VE --limit 20
```

`show` lista los tres tipos; los que nunca se decidieron aparecen como `DISABLED | sin dictamen | por defecto (nunca decidido)`.

## Encender (solo con dictamen)

Plano de plataforma (pool **admin**). Exige el **uuid del operador**, la **referencia del dictamen**, la **tasa en basis points** (1 a 10000; 100 bps = 1 %) y una **razón**.

```bash
pnpm --filter @fluvia/payments-core run customer-charges -- enable --country VE --kind late_fee --bps 100 --legal-opinion "BNPL-07/AAAA-NN" --actor <uuid-operador> --reason "Dictamen BNPL-07/AAAA-NN autoriza mora de 1 % sobre la cuota vencida"
```

- La tasa es un **tope** sobre la base que use el flujo (la cuota vencida, el principal…). Qué base usa cada cargo lo fija el dictamen y el diseño del flujo, no este control.
- Repetir la misma decisión (misma tasa y mismo dictamen) responde `UNCHANGED`: no crea fila nueva, pero la orden queda auditada.

## Apagar

```bash
pnpm --filter @fluvia/payments-core run customer-charges -- disable --country VE --kind late_fee --legal-opinion "BNPL-07/AAAA-MM (revocación)" --actor <uuid-operador> --reason "Dictamen revocado el AAAA-MM-DD"
```

Efecto inmediato para todo cargo evaluado después del commit. `--legal-opinion` es opcional al apagar.

## Verificar

1. `customer-charges -- show --country <XX>` muestra el estado esperado.
2. `audit_events`: `action = 'platform.operation'`, `resource_type = 'customer_charge_policy'`, `after_summary->>'operation'` = `customer_charge.enable` o `customer_charge.disable`.
3. Contra la base (admin): `SELECT fluvia_customer_charge_rate_bps('<XX>', 'late_fee');` devuelve la tasa (0 si está apagado).

## Lo que este runbook no resuelve

- **Qué cobrar y cómo informarlo al cliente**: lo fija Legal (BNPL-07) junto con la divulgación previa. Este control solo impide cobrar sin autorización.
- **`country` es el país que pase el flujo** que cobra (normalmente el de la jurisdicción del contrato). Elegir ese país correctamente es responsabilidad del flujo de cuotas cuando exista.
- **Moneda e indexación** del cargo: #93 y #94.
