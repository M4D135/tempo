// Notification interne d'échec d'une tâche planifiée (constat X4), appelée par
// scripts/notify-job-failure.ts depuis deploy/vps/job-alert.sh (OnFailure).
//
// Destinataires (décision 3, relecture du lot 17) : JobRun est une table de la
// plateforme et le bandeau des tâches du hub Administration est réservé aux
// superadministrateurs. L'alerte va donc aux superadministrateurs actifs, qui
// y trouvent le détail. Seulement s'il n'en existe aucun sur la plateforme,
// elle revient aux porteurs actifs de user.manage de chaque organisation, pour
// qu'un échec ne passe pas inaperçu. Une notification par unité et par heure
// (sourceKey) ; ni détail technique ni donnée personnelle.

import type { Prisma } from '@/generated/prisma/client';
import { permissionArrayContains } from '@/server/acl/json-filter';
import { db } from '@/server/db';
import { notify } from './notify';

export const JOB_UNIT_PATTERN = /^tempo-[a-z0-9-]+\.service$/;

export interface JobFailureAlertInput {
  /** Unité systemd en échec, par exemple `tempo-accrual.service`. */
  unit: string;
  now?: Date;
  /** Tests seulement : la plateforme est réduite à ces organisations. */
  organizationIds?: string[];
}

export interface JobFailureAlertResult {
  created: number;
  /** Vrai quand aucun superadministrateur actif n'existe : repli sur user.manage. */
  fallback: boolean;
}

export async function notifyJobFailure(input: JobFailureAlertInput): Promise<JobFailureAlertResult> {
  if (!JOB_UNIT_PATTERN.test(input.unit)) throw new Error('Unité de tâche planifiée invalide.');
  const hour = (input.now ?? new Date()).toISOString().slice(0, 13);
  const active: Prisma.UserWhereInput = {
    status: 'ACTIVE', deletedAt: null,
    ...(input.organizationIds ? { organizationId: { in: input.organizationIds } } : {}),
  };
  const select = { id: true, organizationId: true } as const;
  const superAdmins = await db.user.findMany({ where: { ...active, isSuperAdmin: true }, select });
  const fallback = superAdmins.length === 0;
  const recipients = fallback
    ? await db.user.findMany({
      where: { ...active, roleAssignments: { some: { role: { permissions: { array_contains: permissionArrayContains('user.manage') } } } } },
      select,
    })
    : superAdmins;
  let created = 0;
  for (const recipient of recipients) {
    const result = await notify({ organizationId: recipient.organizationId, userId: recipient.id, type: 'job_failure',
      title: 'Une tâche planifiée de Tempo a échoué',
      body: `${input.unit.replace(/\.service$/, '')} — consultez le journal du serveur ; la tâche sera relancée à son prochain horaire.`,
      actionUrl: '/admin', sourceKey: `job-failure:${input.unit}:${hour}` });
    if (result === 'created') created++;
  }
  return { created, fallback };
}
