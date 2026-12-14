export class PaymentsCoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

export class PaymentIntentNotFoundError extends PaymentsCoreError {
  constructor() {
    super('Payment intent not found');
  }
}

export class InvalidStateTransitionError extends PaymentsCoreError {
  constructor(
    readonly from: string,
    readonly to: string
  ) {
    super(`Illegal payment state transition: ${from} -> ${to}`);
  }
}

export class RefundNotFoundError extends PaymentsCoreError {
  constructor() {
    super('Refund not found');
  }
}

export class CheckoutSessionNotFoundError extends PaymentsCoreError {
  constructor() {
    super('Checkout session not found');
  }
}

/** F3-05b: la sesión referencia un customer inexistente o de otro tenant. */
export class CheckoutSessionInvalidCustomerError extends PaymentsCoreError {
  constructor() {
    super('The referenced customer does not exist');
  }
}

/**
 * La `success_url`/`cancel_url` no es una URL http(s) segura (p. ej. esquema
 * `javascript:`). Defensa en profundidad: la API ya la rechaza al validar.
 */
export class CheckoutSessionInvalidRedirectUrlError extends PaymentsCoreError {
  constructor(readonly field: 'success_url' | 'cancel_url') {
    super(`${field} must be an absolute http(s) URL`);
  }
}

export class PaymentLinkNotFoundError extends PaymentsCoreError {
  constructor() {
    super('Payment link not found');
  }
}

/** F3-06: el link referencia un merchant inexistente o de otro tenant. */
export class PaymentLinkInvalidMerchantError extends PaymentsCoreError {
  constructor() {
    super('The referenced merchant does not exist');
  }
}

/** F3-08: Σ refunds activos+aplicados jamás supera lo capturado (V4 Nivel A). */
export class RefundAmountExceedsRemainingError extends PaymentsCoreError {
  constructor(
    readonly requested: string,
    readonly remaining: string
  ) {
    super(
      `Refund amount ${requested} exceeds the remaining refundable amount ${remaining} (captured minus applied and in-flight refunds)`
    );
  }
}

export class PayoutNotFoundError extends PaymentsCoreError {
  constructor() {
    super('Payout not found');
  }
}

/**
 * F4-07: un payout jamás puede emitir más que el disponible del comercio (menos
 * los payouts ya en vuelo). Pre-chequeo en fase 1; el guard AUD-P1-010 del motor
 * es la protección atómica final. V4 Nivel A (conservador: jamás sobre-paga).
 */
export class InsufficientPayoutBalanceError extends PaymentsCoreError {
  constructor(
    readonly requested: string,
    readonly available: string
  ) {
    super(
      `Payout amount ${requested} exceeds the merchant's available balance ${available} (available minus in-flight payouts)`
    );
  }
}

export class DisputeNotFoundError extends PaymentsCoreError {
  constructor() {
    super('Dispute not found');
  }
}

/**
 * F4-08: abrir una disputa aparta el monto disputado del disponible del comercio
 * (available -> dispute.reserve); en el sandbox v1 el guard de no-negatividad
 * AUD-P1-010 impide apartar más de lo disponible. (En real una disputa puede
 * dejar al comercio en negativo: modelo de saldo deudor, decisión mayor futura.)
 */
export class InsufficientDisputeBalanceError extends PaymentsCoreError {
  constructor(
    readonly amount: string,
    readonly available: string
  ) {
    super(
      `Dispute amount ${amount} exceeds the merchant's available balance ${available} (cannot set aside more than available in sandbox v1)`
    );
  }
}

/**
 * #84: la liquidación en otra moneda no es representable. Redondea a 0 unidades
 * menores (se cobraría algo y se liquidaría nada; el CHECK de 0073 lo rechazaría
 * con un error crudo de Postgres) o no cabe en BIGINT. Se valida ANTES del INSERT.
 */
export class SettlementAmountOutOfRangeError extends PaymentsCoreError {
  constructor(
    readonly settlementAmount: bigint,
    readonly settlementCurrency: string
  ) {
    super(
      `Settlement amount ${settlementAmount} ${settlementCurrency} is out of range ` +
        '(must be > 0 and fit in a signed 64-bit integer)'
    );
  }
}
