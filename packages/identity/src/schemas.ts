import { z } from 'zod';
import { CURRENCY_CODES, type CurrencyCode } from '@fluvia/money';
import { parseVeRif } from './ve-rif.js';

/**
 * DTOs de entrada del dominio identity. Todos `.strict()`:
 * una clave desconocida es un error, no un dato ignorado (anti mass-assignment).
 */

export const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,48}$/;

// Campos compartidos entre el alta clasica (con ownerEmail) y el onboarding de
// F6.5C2 (usuario existente): UNA sola definicion de validacion/normalizacion.
const OrganizationNameSchema = z.string().trim().min(2).max(120);
const OrganizationSlugSchema = z
  .string()
  .regex(SLUG_RE, 'slug must be lowercase alphanumeric with hyphens (2-49 chars)');

export const CreateOrganizationSchema = z
  .object({
    organizationName: OrganizationNameSchema,
    slug: OrganizationSlugSchema,
    ownerEmail: z.string().trim().email().max(254),
  })
  .strict();

export type CreateOrganizationInput = z.infer<typeof CreateOrganizationSchema>;

/**
 * F6.5C2 Paso A: crear organizacion para un usuario YA existente y autenticado
 * (plano de plataforma). El userId viene de la sesion, jamas del body.
 */
export const CreateOrganizationForUserSchema = z
  .object({
    userId: z.string().uuid(),
    organizationName: OrganizationNameSchema,
    slug: OrganizationSlugSchema,
  })
  .strict();

export type CreateOrganizationForUserInput = z.infer<typeof CreateOrganizationForUserSchema>;

/**
 * #92 — afiliación estatal declarada por quien da de alta el comercio:
 *  - `none`: sin participación ni control estatal;
 *  - `government`: es un órgano o ente del Gobierno (ministerio, banco central…);
 *  - `state_owned`: un Estado posee el 50 % o más, o lo controla (p. ej. PDVSA).
 * Obligatoria y sin default: un default `none` sería una declaración falsa por
 * omisión. `government`/`state_owned` se rechazan en el motor hasta dictamen.
 */
export const STATE_AFFILIATIONS = ['none', 'government', 'state_owned'] as const;
export type StateAffiliation = (typeof STATE_AFFILIATIONS)[number];

/**
 * #86 — RIF del comercio venezolano. Se acepta como lo escribe la gente
 * (`J-07013380-5`, `j 07013380 5`) y sale en forma canónica (`J070133805`),
 * así que volver a parsear la salida da lo mismo (las rutas del API parsean y
 * el servicio vuelve a parsear). El motor (0072) comprueba otra vez el dígito.
 */
const VeRifSchema = z
  .string()
  .max(20)
  .transform((raw, ctx) => {
    const rif = parseVeRif(raw);
    if (rif === null) {
      ctx.addIssue({ code: 'custom', message: 'taxId must be a valid Venezuelan RIF' });
      return z.NEVER;
    }
    return rif;
  });

export const CreateMerchantSchema = z
  .object({
    name: z.string().trim().min(2).max(80),
    stateAffiliation: z.enum(STATE_AFFILIATIONS),
    country: z
      .string()
      .regex(/^[A-Z]{2}$/, 'country must be an ISO 3166-1 alpha-2 code')
      .default('CO'),
    defaultCurrency: z.enum(CURRENCY_CODES as [CurrencyCode, ...CurrencyCode[]]).default('COP'),
    taxId: VeRifSchema.optional(),
  })
  .strict()
  .superRefine((m, ctx) => {
    // Obligatorio para VE (el motor responde FV455 si alguien se salta esto);
    // en otros países no hay validador todavía, así que no se guarda nada que
    // no se pueda comprobar.
    if (m.country === 'VE' && m.taxId === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['taxId'],
        message: 'taxId (RIF) is required for VE merchants',
      });
    }
    if (m.country !== 'VE' && m.taxId !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['taxId'],
        message: 'taxId is only supported for VE merchants',
      });
    }
  });

export type CreateMerchantInput = z.input<typeof CreateMerchantSchema>;

export const UpdateMerchantSchema = z
  .object({
    name: z.string().trim().min(2).max(80),
  })
  .strict();

export type UpdateMerchantInput = z.infer<typeof UpdateMerchantSchema>;

/**
 * Metadata de recurso (semántica tipo Stripe): hasta 50 claves, clave ≤40 y
 * valor ≤500 caracteres. Bolsa de datos del comercio, jamás interpretada por
 * Fluvia — pero acotada para que no sea un vector de abuso de almacenamiento.
 */
export const ResourceMetadataSchema = z
  .record(z.string().trim().min(1).max(40), z.string().max(500))
  .refine((m) => Object.keys(m).length <= 50, 'metadata allows at most 50 keys');

// Al menos un campo identificatorio: un customer totalmente vacío no tiene
// sentido y suele ser un error del integrador.
const CustomerCore = {
  email: z.string().trim().email().max(254).optional(),
  name: z.string().trim().min(1).max(200).optional(),
  phone: z.string().trim().min(1).max(40).optional(),
  description: z.string().trim().min(1).max(500).optional(),
  metadata: ResourceMetadataSchema.optional(),
};

export const CreateCustomerSchema = z
  .object(CustomerCore)
  .strict()
  .refine(
    (c) => c.email !== undefined || c.name !== undefined || c.phone !== undefined,
    'a customer requires at least one of: email, name, phone'
  );

export type CreateCustomerInput = z.infer<typeof CreateCustomerSchema>;

// Update: todos los campos opcionales; al menos uno presente (un PATCH vacío
// no es una operación válida). `null` limpia el campo (email/name/phone/desc).
export const UpdateCustomerSchema = z
  .object({
    email: z.string().trim().email().max(254).nullable().optional(),
    name: z.string().trim().min(1).max(200).nullable().optional(),
    phone: z.string().trim().min(1).max(40).nullable().optional(),
    description: z.string().trim().min(1).max(500).nullable().optional(),
    metadata: ResourceMetadataSchema.optional(),
  })
  .strict()
  .refine((c) => Object.keys(c).length > 0, 'update requires at least one field');

export type UpdateCustomerInput = z.infer<typeof UpdateCustomerSchema>;
