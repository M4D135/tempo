/**
 * Clôture annuelle des soldes : EXPIRATION sur N, CARRYOVER sur N+1.
 *
 * Usage :
 *   npx tsx scripts/close-year.ts [année] [--dry-run] [--org <id>]
 *
 * - Défaut : uniquement les organisations commençant un nouvel exercice aujourd’hui. Aucun rattrapage historique automatique.
 * - --dry-run : aperçu sans écriture (previewCloseout), multi-organisation.
 * - --org <id> : limite à une organisation (défaut : toutes les organisations).
 * - Idempotent — rejouable sans effet de bord.
 *
 * NE JAMAIS lancer sans avoir vérifié la base ciblée (DATABASE_URL).
 */
import 'dotenv/config';
import { db } from '../src/server/db';
import { closeYear, previewCloseout } from '../src/server/services/closeout';
import { closeoutYearDue } from '../src/server/domain/period';
import { parseCloseYearOptions } from './close-year-options';
import { todayISO } from '../src/lib/dates';
import { runTrackedJob, type JobOutcome } from './lib/job-run';

async function closeout(requestedYear: number | null, dryRun: boolean, orgId: string | null): Promise<JobOutcome> {
  const foundOrgs = orgId
    ? await db.organization.findMany({ where: { id: orgId } })
    : await db.organization.findMany({ orderBy: { createdAt: 'asc' } });
  if (foundOrgs.length === 0) throw new Error('Aucune organisation trouvée.');
  const now = new Date();
  const orgs = foundOrgs.flatMap((org) => {
    const year = requestedYear ?? closeoutYearDue(org.settings, todayISO(org.timezone, now));
    return year === null ? [] : [{ ...org, year }];
  });
  if (!orgs.length) { console.log('Aucune clôture arrivée à échéance aujourd’hui.'); return { summary: { organizations: 0 } }; }

  if (dryRun) {
    console.log(`=== APERÇU clôture ${requestedYear ?? 'à échéance'} (${orgs.length} organisation(s)) — AUCUNE ÉCRITURE ===`);
    for (const org of orgs) {
      const year = org.year;
      const preview = await previewCloseout(org.id, year);
      console.log(`\n« ${org.name} » : ${preview.totals.accounts} compte(s), ` +
        `${preview.totals.expired} expiration(s), ${preview.totals.carried} report(s), ${preview.totals.skipped} ignoré(s).`);
      if (preview.totals.debts > 0) {
        console.log(`  ⚠ ${preview.totals.debts} découvert(s) reporté(s).`);
      }
      for (const item of preview.items.filter((i) => i.expired > 0 || i.carryover > 0)) {
        console.log(`  ${item.userName.padEnd(28)} ${item.leaveTypeCode}  ` +
          `dispo=${item.available}  report=${item.carryover}  expire=${item.expired}`);
      }
    }
    return {};
  }

  console.log(`=== CLÔTURE ${requestedYear ?? 'à échéance'} sur ${orgs.length} organisation(s) ===`);
  const totals = { organizations: orgs.length, accounts: 0, expired: 0, carried: 0, skipped: 0, debts: 0 };
  for (const org of orgs) {
    const year = org.year;
    const actor = await db.user.findFirst({
      where: {
        organizationId: org.id,
        status: 'ACTIVE',
        deletedAt: null,
        OR: [
          { isSuperAdmin: true },
          {
            roleAssignments: {
              some: {
                role: {
                  organizationId: org.id,
                  permissions: {
                    array_contains: ['balance.adjust', 'balance.allocate'],
                  },
                },
              },
            },
          },
        ],
      },
      orderBy: { createdAt: 'asc' },
      select: { id: true, email: true },
    });
    if (!actor) {
      throw new Error(
        `Aucun acteur actif avec « balance.adjust » et « balance.allocate » dans « ${org.name} ».`,
      );
    }
    console.log(`\n« ${org.name} » — audit porté par ${actor.email}…`);
    const result = await closeYear(org.id, year, actor.id);
    console.log('Résultat :', {
      comptesClôturés: result.accounts,
      expirations: result.expired,
      reports: result.carried,
      ignorés: result.skipped,
      découverts: result.debts,
      plafonds: result.caps,
    });
    totals.accounts += result.accounts;
    totals.expired += result.expired;
    totals.carried += result.carried;
    totals.skipped += result.skipped;
    totals.debts += result.debts;
  }
  return { summary: totals };
}

async function main() {
  const { year, dryRun, orgId } = parseCloseYearOptions(process.argv.slice(2));
  // Seule la clôture complète, celle du minuteur, entre au suivi JobRun : un
  // aperçu ou une reprise limitée à une organisation n'est pas la tâche planifiée.
  if (dryRun || orgId || year !== null) {
    await closeout(year, dryRun, orgId);
    return;
  }
  await runTrackedJob('closeout', () => closeout(year, false, null));
}

main()
  .catch((e) => { console.error(e); process.exit(1); })
  .finally(() => db.$disconnect());
