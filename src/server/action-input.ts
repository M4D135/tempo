import { z } from 'zod';
import { isValidISODate } from '@/lib/dates';
import { DomainError } from '@/server/services/errors';

/**
 * Constat S6 : une action serveur est un point d'entrée réseau. Ses arguments
 * nus sont validés en tête, avant toute lecture ou écriture ; une valeur
 * inattendue devient un refus lisible (400), jamais une valeur transmise telle
 * quelle au service.
 */
export function actionInput<T extends z.ZodType>(schema: T, value: unknown): z.infer<T> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new DomainError('invalid_action_input', 'La demande envoyée est invalide. Rechargez la page puis recommencez.', 400);
  return parsed.data;
}

/** Identifiant d'enregistrement (cuid, uuid ou clé courte). */
export const actionId = z.string().min(1).max(100);
/** Version optimiste d'un enregistrement. */
export const actionVersion = z.number().int().min(0).max(1_000_000_000);
/** Date civile AAAA-MM-JJ existante. */
export const actionDate = z.string().refine(isValidISODate);
