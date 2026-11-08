// Rapport G §12 : Organization.settings est un objet JSON partagé par
// plusieurs réglages (période CP, SSO, célébrations, bandeau partagé, textes
// publics). Chaque écrivain le relit puis le réécrit en entier : sans verrou,
// deux enregistrements simultanés de clés différentes s'écrasaient.
//
// Règle : tout écrivain appelle lockOrganizationSettings dans SA transaction
// (withSerializable), fusionne sa clé dans la valeur rendue, puis écrit.

import type { Prisma } from '@/generated/prisma/client';
import { lockOrganizationRow } from './feature-configuration';
import { notFound } from './errors';

type Tx = Prisma.TransactionClient;

/** Lecture défensive : une valeur non objet est traitée comme vide. */
export function organizationSettingsRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/**
 * Prend le verrou exclusif de la ligne Organization (le même que la
 * configuration des fonctionnalités) puis rend la valeur fraîche de settings.
 * Un écrivain concurrent attend la fin de la transaction ; en isolation
 * sérialisable, il est ensuite rejoué par withSerializable et relit la valeur
 * à jour au lieu d'écraser la clé de l'autre.
 */
export async function lockOrganizationSettings(tx: Tx, organizationId: string): Promise<Record<string, unknown>> {
  await lockOrganizationRow(tx, organizationId, true);
  const organization = await tx.organization.findUnique({ where: { id: organizationId }, select: { settings: true } });
  if (!organization) throw notFound('Organisation');
  return organizationSettingsRecord(organization.settings);
}
