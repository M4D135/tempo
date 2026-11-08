// Chargement idempotent du catalogue légal des congés pour événements
// familiaux (L3142-4, L3142-1-1) : crée les types et politiques absents ;
// pour un code déjà présent, relève un plafond enregistré sous la durée
// légale (jamais l'inverse) et le dit. Déclenché par un administrateur,
// audité, rien d'automatique au déploiement.

import { db } from '@/server/db';
import { checkPermission } from '@/server/acl/engine';
import { audit } from '@/server/services/audit';
import { forbidden } from '@/server/services/errors';
import { FAMILY_LEAVE_CATALOG, FAMILY_LEAVE_VERIFIED_ON } from '@/server/domain/family-leave-catalog';

type Actor = { id: string; organizationId: string };

export interface FamilyCatalogResult {
  created: string[];
  skipped: string[];
  /** Plafonds relevés à la durée légale : code, ancienne et nouvelle valeur. */
  raised: { code: string; from: number | null; to: number }[];
}

export async function loadFamilyLeaveCatalog(actor: Actor): Promise<FamilyCatalogResult> {
  if (!(await checkPermission(actor.id, 'type.manage'))) {
    throw forbidden('Charger le catalogue légal est réservé à la gestion des types d’absence.');
  }
  const existing = await db.leaveType.findMany({
    where: { organizationId: actor.organizationId },
    select: { id: true, code: true },
  });
  const known = new Map(existing.map((type) => [type.code, type.id]));
  const created: string[] = [];
  const skipped: string[] = [];
  const raised: FamilyCatalogResult['raised'] = [];

  for (const entry of FAMILY_LEAVE_CATALOG) {
    const knownTypeId = known.get(entry.code);
    if (knownTypeId) {
      skipped.push(entry.code);
      // Seul un plafond inférieur à la durée légale est relevé ; un plafond
      // absent (illimité) ou plus généreux est conservé.
      const policies = await db.leavePolicy.findMany({
        where: { leaveTypeId: knownTypeId, active: true, maximumConsecutiveDays: { lt: entry.maxDays } },
        select: { id: true, maximumConsecutiveDays: true },
      });
      for (const policy of policies) {
        await db.leavePolicy.update({ where: { id: policy.id }, data: { maximumConsecutiveDays: entry.maxDays } });
        raised.push({ code: entry.code, from: policy.maximumConsecutiveDays === null ? null : Number(policy.maximumConsecutiveDays), to: entry.maxDays });
      }
      continue;
    }
    const type = await db.leaveType.create({
      data: {
        organizationId: actor.organizationId,
        code: entry.code,
        label: entry.label,
        description: entry.description,
        color: '#D68A2E',
        requiresBalance: false,
        countsAsRest: false,
        privacyLevel: 'MASKED',
        sortOrder: 60 + created.length,
        active: true,
      },
    });
    await db.leavePolicy.create({
      data: {
        leaveTypeId: type.id,
        name: `Politique ${entry.label}`,
        balanceRequired: false,
        allowNegative: false,
        reserveOnSubmit: false,
        minimumNoticeDays: 0,
        maximumConsecutiveDays: entry.maxDays,
        extraApprovalThresholdDays: null,
        requireComment: false,
      },
    });
    created.push(entry.code);
  }

  await audit({
    organizationId: actor.organizationId,
    actorId: actor.id,
    action: 'family_leave_catalog.load',
    subjectType: 'organization',
    subjectId: actor.organizationId,
    data: { createdCount: created.length, skippedCount: skipped.length, raised, verifiedOn: FAMILY_LEAVE_VERIFIED_ON },
  });

  return { created, skipped, raised };
}
