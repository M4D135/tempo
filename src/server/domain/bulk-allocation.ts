// Moteur PUR de l'allocation groupée : canonisation du payload (liaison
// d'idempotence et d'aperçu), clés du grand livre, borne de la date d'attribution.
// Aucune I/O, aucun import Prisma (conformité AGENTS.md).

export interface BulkAllocationPayload {
  organizationId: string;
  actorId: string;
  leaveTypeId: string;
  year: number;
  quantity: number;
  effectiveDate: string;
  reason: string;
  /** Ensemble EXACT des bénéficiaires résolus (IDs triés) : l'aperçu est lié à
   * cette résolution, pas au seul périmètre, pour qu'un réessai ne puisse pas
   * créditer de nouveaux entrants et qu'un ajout d'équipe entre aperçu et
   * confirmation force un nouvel aperçu. */
  beneficiaryIds: string[];
  /** Décision d'éligibilité de l'aperçu, triée par identifiant. Un compte gelé
   * ou verrouillé qui apparaît/disparaît entre l'aperçu et la confirmation change
   * le hash : la confirmation est refusée comme périmée au lieu d'appliquer
   * silencieusement un autre lot. */
  eligibility?: Array<{ id: string; willCredit: boolean }>;
}

/** Périmètre canonique (libellé/audit) : équipe, liste triée, ou tous les actifs. */
export function bulkAllocationScopeKey(input: {
  teamId?: string | null;
  userIds?: string[] | null;
}): string {
  if (input.teamId) return `team:${input.teamId}`;
  if (input.userIds && input.userIds.length > 0) {
    return `users:${[...new Set(input.userIds)].sort().join(',')}`;
  }
  return 'all';
}

/** Représentation stable (ordre de champs figé) servant de base au hash d'aperçu. */
export function canonicalBulkAllocationPayload(p: BulkAllocationPayload): string {
  return JSON.stringify([
    p.organizationId,
    p.actorId,
    p.leaveTypeId,
    p.year,
    p.quantity,
    p.effectiveDate,
    p.reason,
    [...p.beneficiaryIds].sort(),
    p.eligibility
      ? p.eligibility
          .map((entry) => [entry.id, entry.willCredit])
          .sort((a, b) => String(a[0]).localeCompare(String(b[0])))
      : null,
  ]);
}

export function bulkAllocationSourceKeyPrefix(input: {
  organizationId: string;
  actorId: string;
  clientRequestId: string;
}): string {
  return `admin-allocation:${input.organizationId}:${input.actorId}:${input.clientRequestId}:`;
}

/**
 * Clé d'écriture incluant le hash du payload : rejouer la MÊME soumission reste
 * idempotent (même clé → ignorée), alors qu'une soumission réutilisée avec une
 * saisie différente produit une clé distincte (détectée et refusée par le service).
 */
export function bulkAllocationSourceKey(prefix: string, payloadHash: string, userId: string): string {
  return `${prefix}${payloadHash}:${userId}`;
}

export function bulkAllocationSourceKeyMatchesPrefix(
  sourceKey: string,
  prefix: string,
  payloadHash: string,
): boolean {
  return sourceKey.startsWith(`${prefix}${payloadHash}:`);
}

/**
 * Date d'attribution civile d'une allocation PONCTUELLE : soit la date demandée,
 * soit « aujourd'hui » borné à l'exercice. La date doit tomber dans l'exercice
 * choisi ET ne pas être future : une attribution à venir relève des programmes
 * de recharge (qui postent à leur date d'occurrence).
 *
 * Exception unique et symétrique avec l'omission : quand l'exercice choisi est
 * entièrement futur (`today < periodStart`), sa date de début est acceptée pour
 * préfinancer N+1. Une autre date future reste refusée.
 */
export function clampEffectiveDate(
  today: string,
  requested: string | undefined,
  bounds: { periodStart: string; periodEnd: string },
): { ok: true; effectiveDate: string } | { ok: false; error: string } {
  if (requested === undefined) {
    const clamped = today < bounds.periodStart
      ? bounds.periodStart
      : today > bounds.periodEnd
        ? bounds.periodEnd
        : today;
    return { ok: true, effectiveDate: clamped };
  }
  if (requested < bounds.periodStart || requested > bounds.periodEnd) {
    return {
      ok: false,
      error: `La date d’attribution doit être comprise dans l’exercice choisi (${bounds.periodStart} au ${bounds.periodEnd}).`,
    };
  }
  const fundingNextExercise = today < bounds.periodStart && requested === bounds.periodStart;
  if (requested > today && !fundingNextExercise) {
    return {
      ok: false,
      error: 'Une allocation ponctuelle ne peut pas être datée dans le futur : programmez cette attribution via un programme de recharge.',
    };
  }
  return { ok: true, effectiveDate: requested };
}
