export class IdentityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

export class OrganizationSlugTakenError extends IdentityError {
  constructor(readonly slug: string) {
    super(`Organization slug already in use: "${slug}"`);
  }
}

export class EmailTakenError extends IdentityError {
  constructor() {
    // Sin incluir el email en el mensaje: los errores no deben facilitar
    // enumeracion ni terminar en logs con PII innecesaria.
    super('A user with this email already exists');
  }
}

export class MerchantNameTakenError extends IdentityError {
  constructor(readonly merchantName: string) {
    super(`A merchant with this name already exists in the organization`);
  }
}

export class OrganizationNotFoundError extends IdentityError {
  constructor() {
    super('Organization not found');
  }
}

export class MerchantNotFoundError extends IdentityError {
  constructor() {
    super('Merchant not found');
  }
}

export class CustomerNotFoundError extends IdentityError {
  constructor() {
    super('Customer not found');
  }
}

/**
 * F6.5C2 — errores tipados del onboarding. Los mensajes son internos (solo
 * logs); el cliente recibe el codigo estable del catalogo v1 del API.
 */

/** El usuario ya es owner de una organizacion y el payload NO coincide. */
export class OnboardingAlreadyCompletedError extends IdentityError {
  constructor() {
    super('Organization onboarding is already completed for this user');
  }
}

/** El merchant de onboarding ya existe (payload distinto o >1 merchants). */
export class MerchantOnboardingAlreadyCompletedError extends IdentityError {
  constructor() {
    super('Merchant onboarding is already completed for this organization');
  }
}

/** El usuario del onboarding no existe o esta eliminado (sesion invalida). */
export class OnboardingUserNotFoundError extends IdentityError {
  constructor() {
    super('Onboarding user does not exist or is deleted');
  }
}

/** El usuario del onboarding no tiene el email verificado. */
export class OnboardingEmailNotVerifiedError extends IdentityError {
  constructor() {
    super('Onboarding requires a verified email address');
  }
}

/**
 * #92 — el MOTOR (0069) rechazó el alta o la edición del comercio: afiliación
 * estatal declarada o nombre en la lista de bloqueo de plataforma. El cliente
 * recibe `merchant_onboarding_blocked` sin el motivo concreto.
 */
export class MerchantOnboardingBlockedError extends IdentityError {
  constructor() {
    super('Merchant cannot be onboarded or reactivated until the sanctions opinion (#92)');
  }
}

/** SQLSTATE del guard de alta de comercios (0069). */
export const MERCHANT_ONBOARDING_BLOCKED_SQLSTATE = 'FV452';

/** true si err viene del guard de alta de comercios (0069). */
export function isMerchantOnboardingBlockedDbError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as { code?: unknown }).code === MERCHANT_ONBOARDING_BLOCKED_SQLSTATE
  );
}

/**
 * #90 — el MOTOR (0071) no deja activo un comercio con una coincidencia SDN
 * abierta o confirmada (o una nueva sin registrar). Solo lo ve el plano de
 * plataforma (descongelar); al comercio no se le dice que tiene una coincidencia.
 */
export class MerchantSanctionsHoldError extends IdentityError {
  constructor() {
    super('Merchant has a sanctions screening match pending review or confirmed (#90)');
  }
}

/** SQLSTATE del guard de sanciones de comercios (0071). */
export const MERCHANT_SANCTIONS_HOLD_SQLSTATE = 'FV454';

/** true si err viene del guard de sanciones de comercios (0071). */
export function isMerchantSanctionsHoldDbError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as { code?: unknown }).code === MERCHANT_SANCTIONS_HOLD_SQLSTATE
  );
}

/** true si err es una violacion de unicidad de Postgres (23505), opcionalmente de un constraint concreto. */
export function isUniqueViolation(err: unknown, constraint?: string): boolean {
  const e = err as { code?: string; constraint?: string } | null;
  return e?.code === '23505' && (constraint === undefined || e.constraint === constraint);
}
