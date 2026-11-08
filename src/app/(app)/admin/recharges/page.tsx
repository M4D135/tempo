import type { Metadata } from 'next';
import Link from 'next/link';
import { db } from '@/server/db';
import { Card, PageHeader, EmptyState } from '@/components/ui';
import { requirePageAllPermissions } from '@/server/page-guards';
import { organizationLeavePeriod } from '@/server/services/leave-period';
import { getScheduledTasks } from '@/server/services/scheduled-tasks';
import { todayISO } from '@/lib/dates';
import { nextOccurrence, type RechargeCadence, type RechargeSpec } from '@/server/domain/recharge-programs';
import { RechargeForm } from './recharge-form';
import { RechargeProgramCard, type ProgramData, type RunData } from './program-card';

export const metadata: Metadata = { title: 'Programmes de recharge' };

function specOf(p: {
  cadence: string; firstDate: string; endDate: string | null; dayOfMonth: number | null; monthOfYear: number | null;
}): RechargeSpec {
  return {
    cadence: p.cadence as RechargeCadence,
    firstDate: p.firstDate,
    endDate: p.endDate,
    dayOfMonth: p.dayOfMonth,
    monthOfYear: p.monthOfYear,
  };
}

function parseUserIds(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

export default async function AdminRechargesPage() {
  const admin = await requirePageAllPermissions(['accrual.manage', 'balance.allocate']);
  const period = await organizationLeavePeriod(db, admin.organizationId);
  const today = todayISO(period.timezone);

  const [programs, leaveTypes, teams, users, runs, timer] = await Promise.all([
    db.rechargeProgram.findMany({
      where: { organizationId: admin.organizationId },
      orderBy: [{ createdAt: 'desc' }],
      include: { leaveType: { select: { label: true } }, _count: { select: { runs: true } } },
    }),
    db.leaveType.findMany({ where: { organizationId: admin.organizationId, active: true }, select: { id: true, label: true }, orderBy: { label: 'asc' } }),
    db.team.findMany({ where: { organizationId: admin.organizationId, active: true }, select: { id: true, name: true }, orderBy: { name: 'asc' } }),
    db.user.findMany({ where: { organizationId: admin.organizationId, status: 'ACTIVE', deletedAt: null }, select: { id: true, firstName: true, lastName: true, displayName: true }, orderBy: [{ firstName: 'asc' }, { lastName: 'asc' }] }),
    db.rechargeRun.findMany({ where: { organizationId: admin.organizationId }, orderBy: [{ occurrenceDate: 'desc' }, { id: 'desc' }], take: 200 }),
    // Lecture seule réservée aux administrateurs autorisés de l'organisation
    // (la page exige déjà accrual.manage + balance.allocate). Le pilotage reste
    // réservé au super-admin via le lien « Piloter les tâches ».
    getScheduledTasks(admin).catch(() => null),
  ]);

  const runsByProgram = new Map<string, RunData[]>();
  for (const r of runs) {
    const list = runsByProgram.get(r.programId) ?? [];
    list.push({
      id: r.id,
      occurrenceDate: r.occurrenceDate,
      status: r.status,
      posted: r.posted,
      skipped: r.skipped,
      failed: r.failed,
      programVersion: r.programVersion,
      quantity: Number(r.quantity),
      replayable: ['FAILED', 'PARTIAL', 'DEFERRED'].includes(r.status),
    });
    runsByProgram.set(r.programId, list);
  }

  const rechargeTimer = timer?.available ? timer.tasks.find((t) => t.job === 'recharge') ?? null : null;
  const userOptions = users.map((u) => ({ id: u.id, name: u.displayName ?? `${u.firstName} ${u.lastName}`.trim() }));

  return (
    <div className="space-y-6">
      <PageHeader
        title="Programmes de recharge"
        subtitle="Crédits récurrents planifiés. OFF par défaut : un programme ne crédite qu’une fois activé, et le minuteur reste non activé tant que l’exploitation ne l’a pas allumé."
      />

      <Card>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <p className="font-medium">Minuteur d’exécution</p>
            <p className="text-sm text-muted">
              {timer === null
                ? 'État indisponible dans cet environnement : le pilotage systemd est réservé à la production du VPS, où le minuteur n’est activé que sur décision explicite de l’exploitation.'
                : rechargeTimer === null
                  ? 'Minuteur non installé ou verrouillé : les programmes actifs ne seront pas exécutés tant que l’unité tempo-recharge.timer n’est pas installée.'
                  : rechargeTimer.enabled && rechargeTimer.active
                    ? 'Minuteur activé : les occurrences échues sont exécutées automatiquement.'
                    : `Minuteur désactivé (${rechargeTimer.state}) : les programmes actifs ne créditeront qu’après activation explicite du minuteur.`}
            </p>
          </div>
          {admin.isSuperAdmin && <Link href="/admin/taches" className="text-sm font-medium underline">Piloter les tâches</Link>}
        </div>
      </Card>

      <section className="space-y-3">
        <h2 className="text-lg font-semibold">Nouveau programme</h2>
        <RechargeForm leaveTypes={leaveTypes} teams={teams} users={userOptions} />
      </section>

      <section className="space-y-3">
        <h2 className="text-lg font-semibold">Programmes</h2>
        {programs.length === 0 && (
          <EmptyState title="Aucun programme" description="Créez un premier programme ci-dessus, vérifiez l’aperçu serveur, puis activez-le." />
        )}
        {programs.map((p) => {
          const history = runsByProgram.get(p.id) ?? [];
          const lastExecuted = history.reduce<string | undefined>((acc, r) => (!acc || r.occurrenceDate > acc ? r.occurrenceDate : acc), undefined);
          const next = nextOccurrence(specOf(p), today, lastExecuted);
          const program: ProgramData = {
            id: p.id,
            name: p.name,
            reason: p.reason,
            leaveTypeId: p.leaveTypeId,
            cadence: p.cadence as ProgramData['cadence'],
            firstDate: p.firstDate,
            endDate: p.endDate,
            dayOfMonth: p.dayOfMonth,
            monthOfYear: p.monthOfYear,
            quantity: Number(p.quantity),
            scope: p.scope as ProgramData['scope'],
            teamId: p.teamId,
            userIds: parseUserIds(p.userIds),
            hasRuns: p._count.runs > 0,
            status: p.status as ProgramData['status'],
            version: p.version,
            leaveTypeLabel: p.leaveType.label,
            activationEffectiveDate: p.activationEffectiveDate,
          };
          return (
            <RechargeProgramCard
              key={p.id}
              program={program}
              runs={history}
              next={next}
              canManage
              leaveTypes={leaveTypes}
              teams={teams}
              users={userOptions}
            />
          );
        })}
      </section>
    </div>
  );
}
