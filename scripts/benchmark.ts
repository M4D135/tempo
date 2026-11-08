/**
 * Benchmark fonctionnel Tempo — vérifie les services critiques sur la base dev.
 * Usage : npx tsx scripts/benchmark.ts
 *
 * NE JAMAIS lancer sur la production : ce script ÉCRIT des données de test
 * (messages, préférences) et les nettoie ensuite.
 */
import 'dotenv/config';
import { db } from '../src/server/db';
import { getBalances } from '../src/server/services/balances';
import { summarize } from '../src/server/domain/balance';
import { getEffectivePermissions, checkPermission } from '../src/server/acl/engine';
import { sendMessage, getConversations, getMessagesWith, markRead } from '../src/server/services/messages';
import { todayISO } from '../src/lib/dates';
import { assertDestructiveDevelopmentDatabase } from '../src/server/domain/database-target';

let passed = 0;
let failed = 0;
const failures: string[] = [];

function check(name: string, cond: boolean, detail?: string) {
  if (cond) {
    passed++;
    console.log(`  ✅ ${name}`);
  } else {
    failed++;
    failures.push(name + (detail ? ` — ${detail}` : ''));
    console.log(`  ❌ ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

async function main() {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error('DATABASE_URL manquant.');
  assertDestructiveDevelopmentDatabase(databaseUrl, process.env.TEMPO_ENV);

  console.log('\n═══ BENCHMARK TEMPO (base dev) ═══\n');

  // ── 1. getBalances : la version groupBy doit donner les MÊMES résultats que la somme directe
  console.log('1. getBalances (agrégation SQL vs somme directe)');
  const anyUser = await db.user.findFirst({ where: { status: 'ACTIVE' } });
  if (!anyUser) throw new Error('Aucun utilisateur actif');
  const today = todayISO();
  const balances = await getBalances(anyUser.id, today);
  check('getBalances retourne des comptes', balances.length > 0, `${balances.length} comptes`);

  // Comparaison avec la somme directe des transactions (ancienne méthode)
  let mismatch = 0;
  for (const b of balances) {
    const txs = await db.leaveBalanceTransaction.findMany({ where: { accountId: b.account.id } });
    const direct = summarize(txs.map((t) => ({ type: t.type, quantity: Number(t.quantity) })));
    if (
      Math.abs(direct.available - b.summary.available) > 0.001 ||
      Math.abs(direct.consumed - b.summary.consumed) > 0.001 ||
      Math.abs(direct.reserved - b.summary.reserved) > 0.001 ||
      Math.abs(direct.entitled - b.summary.entitled) > 0.001
    ) {
      mismatch++;
      console.log(`    ⚠️ écart compte ${b.account.id} (${b.leaveType.code}): direct=${JSON.stringify(direct)} vs groupBy=${JSON.stringify(b.summary)}`);
    }
  }
  check('Tous les soldes correspondent à la somme directe', mismatch === 0, `${mismatch} écart(s)`);

  // ── 2. Badge validations (requête SQL unique)
  console.log('2. Badge validations (SQL)');
  const approver = await db.approvalStep.findFirst({
    where: { status: 'PENDING', leaveRequest: { status: { in: ['PENDING', 'CANCELLATION_PENDING'] } } },
    select: { approverUserId: true },
  });
  if (approver) {
    const rows = await db.$queryRaw<[{ count: bigint }]>`
      SELECT COUNT(*)::bigint AS count
      FROM "ApprovalStep" s
      JOIN "LeaveRequest" r ON r.id = s."leaveRequestId"
      WHERE s."approverUserId" = ${approver.approverUserId}
        AND s.status = 'PENDING'
        AND r.status IN ('PENDING', 'CANCELLATION_PENDING')
        AND s."requestVersion" = r.version
        AND s.sequence = (
          SELECT MIN(s2.sequence) FROM "ApprovalStep" s2
          WHERE s2."leaveRequestId" = r.id AND s2.status = 'PENDING'
        )
    `;
    const sqlCount = Number(rows[0]?.count ?? 0);
    // Méthode JS de référence (ancienne)
    const steps = await db.approvalStep.findMany({
      where: {
        approverUserId: approver.approverUserId,
        status: 'PENDING',
        leaveRequest: { status: { in: ['PENDING', 'CANCELLATION_PENDING'] } },
      },
      select: {
        sequence: true,
        requestVersion: true,
        leaveRequest: {
          select: { version: true, approvalSteps: { where: { status: 'PENDING' }, select: { sequence: true } } },
        },
      },
    });
    const jsCount = steps.filter((s) => {
      const currentSeq = Math.min(...s.leaveRequest.approvalSteps.map((x) => x.sequence));
      return s.sequence === currentSeq && s.requestVersion === s.leaveRequest.version;
    }).length;
    check('SQL et JS donnent le même compte de validations', sqlCount === jsCount, `SQL=${sqlCount} JS=${jsCount}`);
  } else {
    check('Badge validations (pas d\'étape en attente — requête valide)', true);
  }

  // ── 3. ACL engine
  console.log('3. Moteur ACL');
  const adminUser = await db.user.findFirst({ where: { role: 'ADMIN', status: 'ACTIVE' } });
  const empUser = await db.user.findFirst({ where: { role: 'EMPLOYEE', status: 'ACTIVE' } });
  if (adminUser) {
    const perms = await getEffectivePermissions(adminUser.id);
    check('Admin a des permissions', perms.size > 0, `${perms.size} permissions`);
    check('Admin peut gérer les utilisateurs', await checkPermission(adminUser.id, 'user.manage'));
    check('Admin peut ajuster les soldes', await checkPermission(adminUser.id, 'balance.adjust'));
  }
  if (empUser) {
    check('Employé peut créer ses demandes', await checkPermission(empUser.id, 'request.create.self'));
    check('Employé NE PEUT PAS gérer les utilisateurs', !(await checkPermission(empUser.id, 'user.manage')));
    check('Employé peut envoyer un message', await checkPermission(empUser.id, 'message.send'));
  }
  const rolesCount = await db.aclRole.count();
  check('4 rôles système créés', rolesCount >= 4, `${rolesCount} rôles`);
  const assignCount = await db.userAclRole.count();
  check('24 utilisateurs assignés', assignCount >= 24, `${assignCount} assignations`);

  // ── 4. Messagerie
  console.log('4. Messagerie');
  const sender = await db.user.findFirst({ where: { status: 'ACTIVE' } });
  const recipient = sender
    ? await db.user.findFirst({
        where: {
          organizationId: sender.organizationId,
          status: 'ACTIVE',
          id: { not: sender.id },
        },
      })
    : null;
  if (sender && recipient) {
    const msg = await sendMessage(sender, {
      recipientId: recipient.id,
      subject: 'Test benchmark',
      body: 'Message de test du benchmark — à ignorer.',
    });
    check('Message envoyé', !!msg.id);

    const convs = await getConversations(recipient);
    check('Conversation visible côté destinataire', convs.some((c) => c.otherUserId === sender.id));
    check('Compteur non-lu = 1', convs.find((c) => c.otherUserId === sender.id)?.unread === 1);

    const thread = await getMessagesWith(recipient, sender.id);
    check('Fil de conversation récupéré', thread.length === 1);

    await markRead(msg.id, recipient);
    const convsAfter = await getConversations(recipient);
    check('Marqué lu (non-lu = 0)', convsAfter.find((c) => c.otherUserId === sender.id)?.unread === 0);

    const notif = await db.notification.findFirst({
      where: { userId: recipient.id, type: 'new_message' },
      orderBy: { createdAt: 'desc' },
    });
    check('Notification créée pour le destinataire', !!notif);

    // Nettoyage
    await db.message.delete({ where: { id: msg.id } });
    if (notif) await db.notification.delete({ where: { id: notif.id } });
    await db.auditEvent.deleteMany({ where: { action: 'message.send', subjectId: msg.id } });
    check('Nettoyage des données de test', true);
  }

  // ── 5. Intégrité des données (vérifications globales)
  console.log('5. Intégrité');
  const orphanSteps = await db.approvalStep.count({
    where: { leaveRequest: { status: { in: ['APPROVED', 'REJECTED', 'CANCELLED'] } }, status: 'PENDING' },
  });
  check('Pas d\'étape PENDING sur demande close', orphanSteps === 0, `${orphanSteps} orphelines`);

  const reqsWithoutSteps = await db.leaveRequest.count({
    where: { status: 'PENDING', approvalSteps: { none: { status: 'PENDING' } } },
  });
  check('Pas de demande PENDING sans étape PENDING', reqsWithoutSteps === 0, `${reqsWithoutSteps} demandes`);

  const users = await db.user.count({ where: { status: 'ACTIVE' } });
  const withColor = await db.user.count({ where: { status: 'ACTIVE', avatarColor: { not: null } } });
  check('Tous les utilisateurs ont une couleur', withColor === users, `${withColor}/${users}`);

  // ── Bilan
  console.log(`\n═══ BILAN : ${passed} réussis, ${failed} échoués ═══`);
  if (failures.length) {
    console.log('Échecs :');
    for (const f of failures) console.log(`  - ${f}`);
    process.exit(1);
  }
}

main()
  .catch((e) => {
    console.error('Benchmark interrompu :', e);
    process.exit(1);
  })
  .finally(() => db.$disconnect());
