// scripts/sync-managers.ts
//
// Auto-déduction idempotente des relations manager/équipe.
//
// Règle (simple, déterministe, réversible) :
//   1. Pour chaque Team sans managerId : si elle compte exactement un membre
//      actif avec le profil ACL Manager, on l'affecte comme responsable.
//      Si elle en compte plusieurs ou aucun, on laisse inchangée et on signale.
//   2. Pour chaque User actif sans managerId : on lui affecte le manager de son
//      équipe (primaryTeam.managerId), sauf s'il est lui-même ce manager.
//
// Aucun écrasement de manager existant : l'opération ne remplit que les trous.
// Lancer avec TEMPO_DRY_RUN=1 pour prévisualiser sans écrire.
//
// Usage :
//   pnpm tsx scripts/sync-managers.ts                # dry-run par défaut
//   TEMPO_APPLY=1 pnpm tsx scripts/sync-managers.ts  # applique réellement
//
// Ne jamais pointer vers la base de production sans sauvegarde préalable.

import 'dotenv/config';
import { db } from '../src/server/db';

const APPLY = process.env.TEMPO_APPLY === '1';

async function main() {
  const teams = await db.team.findMany({ where: { active: true } });
  const users = await db.user.findMany({
    where: { status: 'ACTIVE' },
    include: {
      organization: {
        select: { _count: { select: { aclRoles: true } } },
      },
      roleAssignments: {
        where: {
          role: { isSystem: true, sortOrder: 100 },
        },
        select: {
          role: {
            select: { organizationId: true },
          },
        },
      },
    },
  });

  const teamById = new Map(teams.map((t) => [t.id, t]));
  const changes: { teamId: string; teamName: string; newManagerId: string; newManagerLabel: string }[] = [];
  const userChanges: { userId: string; label: string; newManagerLabel: string }[] = [];
  const skipped: string[] = [];

  // 1. Remplir les managers d'équipe manquants.
  for (const team of teams) {
    if (team.managerId) continue;
    const members = users.filter((u) => u.primaryTeamId === team.id);
    const managers = members.filter((u) =>
      u.roleAssignments.some(
        (assignment) => assignment.role.organizationId === u.organizationId,
      )
      || (u.organization._count.aclRoles === 0 && u.role === 'MANAGER'));
    if (managers.length === 1) {
      const m = managers[0];
      changes.push({
        teamId: team.id,
        teamName: team.name,
        newManagerId: m.id,
        newManagerLabel: `${m.firstName} ${m.lastName}`.trim(),
      });
    } else if (managers.length === 0) {
      skipped.push(`Équipe « ${team.name} » : aucun membre avec le profil Manager — laissé inchangé.`);
    } else {
      const names = managers.map((m) => `${m.firstName} ${m.lastName}`.trim()).join(', ');
      skipped.push(`Équipe « ${team.name} » : ${managers.length} managers possibles (${names}) — ambigu, laissé inchangé.`);
    }
  }

  // 2. Remplir les User.managerId manquants depuis Team.managerId.
  const resolvedTeamManager = new Map<string, string>();
  for (const c of changes) resolvedTeamManager.set(c.teamId, c.newManagerId);
  for (const team of teams) if (team.managerId) resolvedTeamManager.set(team.id, team.managerId);

  for (const user of users) {
    if (user.managerId) continue;
    const team = user.primaryTeamId ? teamById.get(user.primaryTeamId) : null;
    const teamManagerId = team ? resolvedTeamManager.get(team.id) ?? null : null;
    if (!teamManagerId) continue;
    if (teamManagerId === user.id) continue; // un manager n'est pas son propre manager
    const mgr = users.find((u) => u.id === teamManagerId);
    if (!mgr) continue;
    userChanges.push({
      userId: user.id,
      label: `${user.firstName} ${user.lastName}`.trim() || user.email,
      newManagerLabel: `${mgr.firstName} ${mgr.lastName}`.trim(),
    });
  }

  // Rapport.
  console.log('\n=== Sync managers ===');
  console.log(`Mode : ${APPLY ? 'APPLY (écriture)' : 'DRY-RUN (lecture seule)'}`);
  console.log(`Équipes : ${changes.length} à remplir, ${teams.length - changes.length} déjà OK`);
  console.log(`Utilisateurs : ${userChanges.length} à remplir, ${users.length - userChanges.length} déjà OK`);
  if (changes.length) {
    console.log("\n— Managers d'équipe à affecter —");
    for (const c of changes) console.log(`  • ${c.teamName} → ${c.newManagerLabel}`);
  }
  if (userChanges.length) {
    console.log('\n— Users à affecter (échantillon 20) —');
    for (const c of userChanges.slice(0, 20)) console.log(`  • ${c.label} → manager ${c.newManagerLabel}`);
    if (userChanges.length > 20) console.log(`  … et ${userChanges.length - 20} autres`);
  }
  if (skipped.length) {
    console.log('\n— Équipes ambiguës / sans manager (laissées inchangées) —');
    for (const s of skipped) console.log(`  ! ${s}`);
  }

  if (!APPLY) {
    console.log('\nDry-run : rien écrit. Relance avec TEMPO_APPLY=1 pour appliquer.');
    return;
  }

  if (changes.length === 0 && userChanges.length === 0) {
    console.log('\nRien à faire.');
    return;
  }

  await db.$transaction(async (tx) => {
    // 1. Managers d'équipe manquants.
    for (const c of changes) {
      await tx.team.update({ where: { id: c.teamId }, data: { managerId: c.newManagerId } });
    }
    // 2. Users sans manager : on les groupe par couple (équipe, manager)
    //    pour appliquer un updateMany par lot plutôt que N updates individuelles.
    const userById = new Map(users.map((u) => [u.id, u]));
    const byTeam: Record<string, string[]> = {};
    for (const uc of userChanges) {
      const u = userById.get(uc.userId);
      if (!u?.primaryTeamId) continue;
      (byTeam[u.primaryTeamId] ??= []).push(uc.userId);
    }
    for (const [teamId, userIds] of Object.entries(byTeam)) {
      const managerId = resolvedTeamManager.get(teamId);
      if (!managerId) continue;
      await tx.user.updateMany({
        where: { id: { in: userIds }, managerId: null },
        data: { managerId },
      });
    }
  });

  console.log(`\n✓ ${changes.length} équipe(s) et ${userChanges.length} utilisateur(s) mis à jour.`);
}

main()
  .catch((err) => {
    console.error('sync-managers: échec —', err);
    process.exit(1);
  })
  .finally(() => db.$disconnect());
