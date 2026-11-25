// Première installation — règles pures (aucune I/O, aucun import Prisma).
//
// Le code d'installation est généré par l'exploitant (pack Linux) et remis à la
// personne qui ouvre Tempo pour la première fois. Il n'est jamais stocké : seule
// son empreinte SHA-256 l'est. Le même calcul est fait en shell par
// l'installateur (« printf '%s' CODE_NORMALISÉ | sha256sum ») : la normalisation
// ci-dessous est donc un contrat, pas un confort de saisie.

import { createHash, randomInt, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import {
  formatSetupCode,
  isWellFormedSetupCode,
  normalizeSetupCode,
  SETUP_CODE_ALPHABET,
  SETUP_CODE_INPUT_MAX,
  SETUP_CODE_LEGACY_LENGTH,
  SETUP_CODE_LENGTH,
} from '@/lib/setup-code';
import { SCHOOL_HOLIDAY_ZONES } from '@/server/domain/school-holidays';

export {
  formatSetupCode,
  isWellFormedSetupCode,
  normalizeSetupCode,
  SETUP_CODE_ALPHABET,
  SETUP_CODE_INPUT_MAX,
  SETUP_CODE_LEGACY_LENGTH,
  SETUP_CODE_LENGTH,
};

/** Identifiant de l'unique ligne « FirstRunSetup ». */
export const FIRST_RUN_SETUP_ID = 'instance';

const CODE_HASH = /^[a-f0-9]{64}$/;
const ORGANIZATION_SLUG = /^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/;

/** Empreinte stockée : SHA-256 hexadécimal du code NORMALISÉ. */
export function hashSetupCode(raw: string): string {
  return createHash('sha256').update(normalizeSetupCode(raw)).digest('hex');
}

export function generateSetupCode(): string {
  let code = '';
  for (let index = 0; index < SETUP_CODE_LENGTH; index += 1) {
    code += SETUP_CODE_ALPHABET[randomInt(SETUP_CODE_ALPHABET.length)];
  }
  return formatSetupCode(code);
}

export function isSetupCodeHash(value: unknown): value is string {
  return typeof value === 'string' && CODE_HASH.test(value);
}

export function isSetupOrganizationSlug(value: unknown): value is string {
  return typeof value === 'string' && ORGANIZATION_SLUG.test(value);
}

/** Comparaison à temps constant de l'empreinte du code saisi. Un code mal formé
 *  est refusé sans comparaison ; une empreinte attendue invalide ne valide rien. */
export function setupCodeMatches(raw: string, expectedHash: string): boolean {
  if (!isWellFormedSetupCode(raw) || !isSetupCodeHash(expectedHash)) return false;
  const actual = Buffer.from(hashSetupCode(raw), 'hex');
  const expected = Buffer.from(expectedHash, 'hex');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

// ── Saisie de l'assistant ────────────────────────────────────────────────────
// Mêmes bornes que les écrans existants : nom et prénom comme la demande de
// compte, mot de passe comme le profil et l'administration (10 à 200).
export const SETUP_PASSWORD_MIN = 10;
export const SETUP_PASSWORD_MAX = 200;

const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;
const singleLine = (label: string, max: number) => z
  .string({ error: `${label} requis.` })
  .trim()
  .min(1, `${label} requis.`)
  .max(max, `${label} trop long (${max} caractères au plus).`)
  .refine((value) => !CONTROL_CHARACTERS.test(value), `${label} : caractères non autorisés.`);

const ZONE_IDS = SCHOOL_HOLIDAY_ZONES.map((zone) => zone.id) as string[];

export const firstRunSetupSchema = z.object({
  code: z.string({ error: 'Code d’installation requis.' }).max(SETUP_CODE_INPUT_MAX, 'Code d’installation invalide.'),
  organizationName: singleLine('Nom de l’organisation', 120)
    .refine((value) => value.length >= 2, 'Nom de l’organisation trop court (2 caractères au moins).'),
  /** Chaîne vide : module des vacances scolaires laissé désactivé. */
  schoolHolidaysZone: z.string().max(16).refine(
    (value) => value === '' || ZONE_IDS.includes(value),
    'Zone de vacances scolaires inconnue.',
  ),
  firstName: singleLine('Prénom', 80),
  lastName: singleLine('Nom', 80),
  email: z
    .string({ error: 'Adresse email requise.' })
    .trim()
    .toLowerCase()
    .max(200, 'Adresse email trop longue.')
    .email('Adresse email invalide.'),
  password: z
    .string({ error: 'Mot de passe requis.' })
    .min(SETUP_PASSWORD_MIN, `Le mot de passe doit contenir au moins ${SETUP_PASSWORD_MIN} caractères.`)
    .max(SETUP_PASSWORD_MAX, 'Mot de passe trop long.'),
  passwordConfirmation: z.string({ error: 'Confirmation du mot de passe requise.' }).max(SETUP_PASSWORD_MAX),
}).refine((value) => value.password === value.passwordConfirmation, {
  message: 'Les deux mots de passe ne sont pas identiques.',
  path: ['passwordConfirmation'],
});

export type FirstRunSetupInput = z.infer<typeof firstRunSetupSchema>;
