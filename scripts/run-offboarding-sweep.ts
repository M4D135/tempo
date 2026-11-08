/**
 * Offboarding — balayage nocturne des utilisateurs désactivés non traités (spec 02).
 *
 * Filet de sécurité : si un utilisateur est passé à DISABLED sans passer par
 * offboardUser (modification directe en base, ancienne UI), ce job termine la
 * cohérence. Idempotent (offboardingProcessedAt).
 *
 * Usage :
 *   npx tsx scripts/run-offboarding-sweep.ts
 *
 * NE JAMAIS lancer sans avoir vérifié la base ciblée (DATABASE_URL).
 */
import 'dotenv/config';
import { db } from '../src/server/db';
import { offboardUser } from '../src/server/services/offboarding';
import { permissionArrayContains } from '../src/server/acl/json-filter';
import { offboardingOutcome } from './lib/job-outcomes';
import { runTrackedJob, type JobOutcome } from './lib/job-run';

async function main(): Promise<JobOutcome> {
  const allPending = await db.user.findMany({
    where: { status: 'DISABLED', offboardingProcessedAt: null },
    select: {
      id: true,
      organizationId: true,
    },
  });
  const pending = allPending;

  if (pending.length === 0) {
    console.log('Aucun utilisateur désactivé non traité.');
    return offboardingOutcome({ pending: 0, ok: 0, failed: 0 });
  }

  console.log(`=== BALAYAGE OFFBOARDING — ${pending.length} utilisateur(s) à traiter ===`);
  // Journal E §9 : identifiants seulement, aucun courriel ni nom dans journald.
  const actorByOrganization = new Map<string, { id: string } | null>();
  let ok = 0;
  let failed = 0;
  for (const u of pending) {
    try {
      if (!actorByOrganization.has(u.organizationId)) {
        const actor = await db.user.findFirst({
          where: {
            organizationId: u.organizationId,
            status: 'ACTIVE',
            OR: [
              { isSuperAdmin: true },
              {
                roleAssignments: {
                  some: {
                    role: {
                      organizationId: u.organizationId,
                      permissions: {
                        array_contains: permissionArrayContains('user.manage'),
                      },
                    },
                  },
                },
              },
            ],
          },
          orderBy: { createdAt: 'asc' },
          select: { id: true },
        });
        actorByOrganization.set(u.organizationId, actor);
      }
      const actor = actorByOrganization.get(u.organizationId);
      if (!actor) {
        throw new Error("Aucun acteur actif avec la permission « user.manage » dans l'organisation.");
      }
      const result = await offboardUser(
        u.id,
        actor.id,
        u.organizationId,
        { reason: 'sweep_nocturne' },
      );
      console.log(`OK ${u.id} : ${result.cancelledRequests} annulation(s), ${result.frozenAccounts} gel(s), ${result.orphanApprovalSteps} réaffectation(s).`);
      ok++;
    } catch (e) {
      console.error(`ÉCHEC ${u.id} :`, e instanceof Error ? e.message : e);
      failed++;
    }
  }
  console.log(`=== TERMINÉ : ${ok} OK, ${failed} échec(s) ===`);
  // Un échec doit faire échouer l'unité, donc déclencher l'alerte (constat X4).
  return offboardingOutcome({ pending: pending.length, ok, failed });
}

runTrackedJob('offboarding-sweep', main).finally(() => db.$disconnect());
