import { getFeatureStates, requireFeatureEnabled } from './feature-configuration';
import { db } from '@/server/db';
import { addDays, todayISO } from '@/lib/dates';
import { getCurrentPeriod } from '@/server/domain/period';
import { summarize } from '@/server/domain/balance';
import { listTeamManagerIdsForUserPeriod } from '@/server/services/team-scope';
import { notify } from './notify';
import { audit } from './audit';

export interface ProjectionResult {
  userId: string;
  periodStart: string;
  periodEnd: string;
  available: number;
  futureAccrual: number;
  projectedBalance: number;
  lostDays: number;
  isInactive: boolean;
}

const PROJECTION_REQUEST_STATUSES = [
  'APPROVED',
  'PENDING',
  'CANCELLATION_PENDING',
  'SHORTEN_PENDING',
] as const;

/**
 * Calcule plusieurs projections avec un nombre constant de requêtes pour une
 * organisation. Les comptes, écritures, politiques et absences à venir sont
 * chargés en lots : ajouter un collaborateur ou un type d'absence ne provoque
 * aucune requête SQL supplémentaire.
 */
export async function computeProjections(
  organizationId: string,
  userIds: readonly string[],
  scenarioDays = 0,
): Promise<ProjectionResult[]> {
  const requestedUserIds = [...new Set(userIds)];
  if (requestedUserIds.length === 0) return [];

  // Le filtre d'organisation est volontairement présent sur chaque racine de
  // lecture métier. Un identifiant reçu d'un autre tenant est simplement exclu.
  const candidates = await db.user.findMany({
    where: {
      id: { in: requestedUserIds },
      organizationId,
    },
    select: {
      id: true,
      primaryTeamId: true,
      organization: { select: { settings: true, timezone: true } },
    },
  });
  const featureStates = await getFeatureStates(organizationId, [...new Set(candidates.flatMap((user) => user.primaryTeamId ? [user.primaryTeamId] : []))]);
  const users = candidates.filter((user) => (user.primaryTeamId ? featureStates.teams[user.primaryTeamId] : featureStates.organization).enabled.balance_projection);
  if (users.length === 0) return [];

  const today = todayISO(users[0].organization.timezone);
  const settings = users[0].organization.settings;
  const period = getCurrentPeriod(settings, today);
  const validUserIds = users.map((user) => user.id);
  const accounts = await db.leaveBalanceAccount.findMany({
    where: {
      userId: { in: validUserIds },
      periodStart: period.periodStart,
      user: { organizationId },
      leaveType: {
        organizationId,
        requiresBalance: true,
        active: true,
        // Les métriques de cette vue sont libellées en jours. Additionner un
        // compte HOURS produirait un total sans unité et donc trompeur.
        unit: 'DAYS',
      },
    },
    select: {
      id: true,
      userId: true,
      leaveTypeId: true,
    },
  });

  const settingsRecord = settings && typeof settings === 'object' && !Array.isArray(settings)
    ? settings as Record<string, unknown>
    : {};
  const configuredMonths = Number(settingsRecord.inactivityProjectionMonths ?? 3);
  const months = Number.isFinite(configuredMonths)
    ? Math.max(1, Math.min(12, Math.trunc(configuredMonths)))
    : 3;
  const cutoff = addDays(today, months * 31);
  const accountIds = accounts.map((account) => account.id);
  const leaveTypeIds = [...new Set(accounts.map((account) => account.leaveTypeId))];

  const [transactionGroups, policies, futureRequestUsers] = await Promise.all([
    accountIds.length > 0
      ? db.leaveBalanceTransaction.groupBy({
          by: ['accountId', 'type'],
          where: {
            accountId: { in: accountIds },
            effectiveDate: { lte: period.periodEnd },
            account: {
              user: { organizationId },
              leaveType: { organizationId },
            },
          },
          _sum: { quantity: true },
        })
      : Promise.resolve([]),
    leaveTypeIds.length > 0
      ? db.leavePolicy.findMany({
          where: {
            leaveTypeId: { in: leaveTypeIds },
            active: true,
            leaveType: { organizationId },
            AND: [
              { OR: [{ validFrom: null }, { validFrom: { lte: period.periodEnd } }] },
              { OR: [{ validTo: null }, { validTo: { gte: period.periodEnd } }] },
            ],
          },
          // Une politique datée prime toujours la politique historique sans
          // validFrom. L'id départage deux versions à date identique.
          orderBy: [
            { leaveTypeId: 'asc' },
            { validFrom: { sort: 'desc', nulls: 'last' } },
            { id: 'desc' },
          ],
          select: {
            id: true,
            leaveTypeId: true,
            carryoverLimit: true,
            accrualRate: true,
          },
        })
      : Promise.resolve([]),
    db.leaveRequest.findMany({
      where: {
        organizationId,
        userId: { in: validUserIds },
        user: { organizationId },
        status: { in: [...PROJECTION_REQUEST_STATUSES] },
        startDate: { gte: today, lte: cutoff },
      },
      distinct: ['userId'],
      select: { userId: true },
    }),
  ]);

  const ledgerByAccount = new Map<string, Array<{
    type: (typeof transactionGroups)[number]['type'];
    quantity: number;
  }>>();
  for (const row of transactionGroups) {
    const entries = ledgerByAccount.get(row.accountId) ?? [];
    entries.push({
      type: row.type,
      quantity: Number(row._sum.quantity ?? 0),
    });
    ledgerByAccount.set(row.accountId, entries);
  }

  const policyByLeaveType = new Map<string, (typeof policies)[number]>();
  for (const policy of policies) {
    // La requête est déjà triée de la version la plus spécifique/récente vers
    // l'historique sans date : la première politique valide est la bonne.
    if (!policyByLeaveType.has(policy.leaveTypeId)) {
      policyByLeaveType.set(policy.leaveTypeId, policy);
    }
  }

  const accountsByUser = new Map<string, typeof accounts>();
  for (const account of accounts) {
    const userAccounts = accountsByUser.get(account.userId) ?? [];
    userAccounts.push(account);
    accountsByUser.set(account.userId, userAccounts);
  }
  const usersWithFutureRequests = new Set(futureRequestUsers.map((row) => row.userId));
  const safeScenarioDays = Number.isFinite(scenarioDays) ? Math.max(0, scenarioDays) : 0;
  const nowMonth = Number(today.slice(0, 4)) * 12 + Number(today.slice(5, 7));
  const endMonth = Number(period.periodEnd.slice(0, 4)) * 12 + Number(period.periodEnd.slice(5, 7));
  const remainingMonths = Math.max(0, endMonth - nowMonth);

  const validUserIdSet = new Set(users.map((user) => user.id));
  return requestedUserIds.filter((userId) => validUserIdSet.has(userId)).map((userId) => {
    let available = 0;
    let futureAccrual = 0;
    let lostDaysBeforeScenario = 0;

    for (const account of accountsByUser.get(userId) ?? []) {
      const accountAvailable = summarize(ledgerByAccount.get(account.id) ?? []).available;
      const policy = policyByLeaveType.get(account.leaveTypeId);
      const accountFutureAccrual = Math.max(0, Number(policy?.accrualRate ?? 0)) * remainingMonths;
      const accountProjectedBalance = accountAvailable + accountFutureAccrual;
      const carryoverLimit = policy?.carryoverLimit == null
        ? null
        : Math.max(0, Number(policy.carryoverLimit));

      available += accountAvailable;
      futureAccrual += accountFutureAccrual;
      // Le plafond appartient au type de congé : il ne doit jamais compenser
      // le reliquat d'un autre compte, notamment un type à report illimité.
      if (carryoverLimit != null) {
        lostDaysBeforeScenario += Math.max(0, accountProjectedBalance - carryoverLimit);
      }
    }

    return {
      userId,
      ...period,
      available,
      futureAccrual,
      projectedBalance: available + futureAccrual - safeScenarioDays,
      // Un scénario sans type explicite consomme en priorité les jours qui
      // expireraient : c'est l'estimation utile et prudente pour l'assistant.
      lostDays: Math.max(0, lostDaysBeforeScenario - safeScenarioDays),
      isInactive: !usersWithFutureRequests.has(userId),
    };
  });
}

export async function computeProjection(
  userId: string,
  scenarioDays = 0,
  organizationId?: string,
): Promise<ProjectionResult> {
  let tenantId = organizationId;
  if (!tenantId) {
    const owner = await db.user.findUnique({
      where: { id: userId },
      select: { organizationId: true },
    });
    if (!owner) throw new Error('Utilisateur introuvable.');
    tenantId = owner.organizationId;
  }
  if (!tenantId) throw new Error('Organisation de l’utilisateur introuvable.');

  const person = await db.user.findFirst({ where: { id: userId, organizationId: tenantId }, select: { primaryTeamId: true } });
  await requireFeatureEnabled(db, tenantId, 'balance_projection', { teamId: person?.primaryTeamId });
  const projection = (await computeProjections(tenantId, [userId], scenarioDays))[0];
  if (!projection) throw new Error('Utilisateur introuvable dans cette organisation.');
  return projection;
}

export async function runProjectionAlerts() {
  const users = await db.user.findMany({
    where: { status: 'ACTIVE' },
    select: {
      id: true,
      organizationId: true,
      managerId: true,
    },
  });
  let sent = 0;
  const usersByOrganization = new Map<string, typeof users>();
  for (const user of users) {
    const organizationUsers = usersByOrganization.get(user.organizationId) ?? [];
    organizationUsers.push(user);
    usersByOrganization.set(user.organizationId, organizationUsers);
  }

  for (const [organizationId, organizationUsers] of usersByOrganization) {
    const projections = await computeProjections(
      organizationId,
      organizationUsers.map((user) => user.id),
    );
    const projectionByUser = new Map(projections.map((projection) => [projection.userId, projection]));

    for (const user of organizationUsers) {
      const projection = projectionByUser.get(user.id);
      if (!projection || (projection.lostDays <= 0 && !projection.isInactive)) continue;
      const body = projection.lostDays > 0
        ? `${projection.lostDays.toLocaleString('fr-FR')} jour(s) risquent d’être perdus au ${projection.periodEnd}.`
        : 'Aucun congé n’est prévu dans les prochains mois.';
      await notify({
        userId: user.id,
        type: 'projection_alert',
        title: 'Projection de vos congés',
        body,
        actionUrl: '/mes-conges',
        sourceKey: `projection:${user.id}:${projection.periodEnd}:${todayISO().slice(0, 7)}`,
      });
      const referenceDay = todayISO();
      const managerIds = new Set(await listTeamManagerIdsForUserPeriod({
        organizationId: user.organizationId,
        userId: user.id,
        period: { start: referenceDay, end: referenceDay },
      }));
      if (user.managerId) managerIds.add(user.managerId);
      const managers = managerIds.size > 0
        ? await db.user.findMany({
            where: {
              id: { in: [...managerIds] },
              organizationId: user.organizationId,
              status: 'ACTIVE',
            },
            select: { id: true },
          })
        : [];
      for (const manager of managers) {
        await notify({
          userId: manager.id,
          type: 'projection_team_alert',
          title: 'Projection de l’équipe à surveiller',
          body: 'Un collaborateur présente un risque de jours perdus ou aucun congé à venir.',
          actionUrl: '/projection-equipe',
          sourceKey: `projection:manager:${user.id}:${projection.periodEnd}:${todayISO().slice(0, 7)}`,
        });
      }
      await audit({
        organizationId: user.organizationId,
        action: 'projection.calculate',
        subjectType: 'user',
        subjectId: user.id,
        data: { lostDays: projection.lostDays, isInactive: projection.isInactive, periodEnd: projection.periodEnd },
      });
      sent++;
    }
  }
  return { sent };
}
