import { BalancePeriodNote } from '@/components/balance-period-note';
import { organizationLeavePeriod } from '@/server/services/leave-period';
import { getFeatureState } from '@/server/services/feature-configuration';
import type { Metadata } from 'next';
import Link from 'next/link';
import { ArrowRight, CalendarPlus, ChevronDown, PartyPopper, Scale } from 'lucide-react';
import { db } from '@/server/db';
import { requirePageUser } from '@/server/auth';
import { getBalances } from '@/server/services/balances';
import {
  diffDays,
  formatDaysFr,
  formatRangeFr,
  todayISO,
  yearOf,
} from '@/lib/dates';
import { Card, EmptyState, PageHeader, StatusBadge, cn } from '@/components/ui';
import { groupConsecutiveLeaves, extractYears, type LeaveLike } from '@/lib/leave-grouping';
import { getPref } from '@/lib/prefs';
import { AnimatedNumber } from '@/components/joy/AnimatedNumber';
import { MesCongesTabs } from './tabs';
import { PersonalExports } from './personal-exports';
import type { Status } from '@/components/ui';
import { computeProjections } from '@/server/services/projection';
import { computeDuration, type DayPart, type ScheduleDay } from '@/server/domain/duration';
import { getHolidaysFor, getScheduleFor } from '@/server/services/context';
import { ProjectionCard } from './projection-card';
import { getEffectivePermissions } from '@/server/acl/engine';

export const metadata: Metadata = { title: 'Mes congés' };

interface LeaveRow extends LeaveLike {
  status: string;
  startPart: DayPart;
  endPart: DayPart;
  chargedQuantity: unknown;
  displayQuantity?: number;
  leaveType: { id: string; label: string; color: string; privacyLevel: string };
  backupUser: { id: string; firstName: string; displayName: string | null } | null;
  transactions: Array<{
    type: string;
    quantity: unknown;
    effectiveDate: string;
  }>;
}

const CONSUMPTION_TYPES = new Set(['CONSUMPTION', 'RESTITUTION']);
const RESERVATION_TYPES = new Set(['RESERVATION', 'RESERVATION_RELEASE']);

function ledgerQuantitiesByYear(leave: LeaveRow): Map<string, number> {
  const hasConsumption = leave.transactions.some((transaction) => transaction.type === 'CONSUMPTION');
  const acceptedTypes = hasConsumption ? CONSUMPTION_TYPES : RESERVATION_TYPES;
  const netByYear = new Map<string, number>();

  for (const transaction of leave.transactions) {
    if (!acceptedTypes.has(transaction.type)) continue;
    // Année de l'absence, pas du compte débité : après une clôture, une
    // absence de décembre peut être payée sur l'exercice suivant.
    const year = transaction.effectiveDate.slice(0, 4);
    netByYear.set(year, (netByYear.get(year) ?? 0) + Number(transaction.quantity));
  }

  const quantities = new Map<string, number>();
  for (const [year, net] of netByYear) {
    if (net < 0) quantities.set(year, -net);
  }
  return quantities;
}

function calculatedQuantitiesByYear(
  leave: LeaveRow,
  schedule: ScheduleDay[],
  holidays: ReadonlySet<string>,
): Map<string, number> {
  if (leave.startDate.slice(0, 4) === leave.endDate.slice(0, 4)) {
    return new Map([[leave.startDate.slice(0, 4), Number(leave.chargedQuantity)]]);
  }

  const duration = computeDuration({
    startDate: leave.startDate,
    endDate: leave.endDate,
    startPart: leave.startPart,
    endPart: leave.endPart,
    schedule,
    holidays,
  });
  const quantities = new Map<string, number>();
  for (const day of duration.breakdown) {
    if (day.charged <= 0) continue;
    const year = day.date.slice(0, 4);
    quantities.set(year, (quantities.get(year) ?? 0) + day.charged);
  }
  return quantities;
}

export default async function MesCongesPage({
  searchParams,
}: {
  searchParams: Promise<{ annee?: string }>;
}) {
  const user = await requirePageUser();
  const balancePeriod = await organizationLeavePeriod(db, user.organizationId);
  const balanceDate = todayISO(balancePeriod.timezone);
  const today = todayISO(user.timezone);
  const params = await searchParams;

  const allLeaves = (await db.leaveRequest.findMany({
    where: { userId: user.id },
    orderBy: { startDate: 'desc' },
    include: {
      leaveType: true,
      backupUser: true,
      transactions: {
        select: {
          type: true,
          quantity: true,
          effectiveDate: true,
        },
      },
    },
  })) as unknown as LeaveRow[];

  const currentYear = String(yearOf(today));
  const years = Array.from(new Set([currentYear, ...extractYears(allLeaves)]))
    .sort((a, b) => Number(b) - Number(a));
  const selectedYear = params.annee && years.includes(params.annee) ? params.annee : currentYear;
  const savedTab = await getPref('mes-conges:tab');

  const firstLeaveDate = allLeaves.reduce(
    (minimum, leave) => leave.startDate < minimum ? leave.startDate : minimum,
    allLeaves[0]?.startDate ?? today,
  );
  const lastLeaveDate = allLeaves.reduce(
    (maximum, leave) => leave.endDate > maximum ? leave.endDate : maximum,
    allLeaves[0]?.endDate ?? today,
  );
  const features = (await getFeatureState(user.organizationId, { teamId: user.primaryTeamId })).enabled;
  const [balances, projections, schedule, holidays, permissions] = await Promise.all([
    getBalances(user.id, balanceDate, undefined, user.organizationId),
    computeProjections(user.organizationId, [user.id]),
    getScheduleFor(user.id),
    getHolidaysFor(user.id, { start: firstLeaveDate, end: lastLeaveDate }),
    getEffectivePermissions(user.id),
  ]);

  const quantitiesByRequest = new Map<string, Map<string, number>>();
  for (const leave of allLeaves) {
    const fromLedger = ledgerQuantitiesByYear(leave);
    quantitiesByRequest.set(
      leave.id,
      fromLedger.size > 0
        ? fromLedger
        : calculatedQuantitiesByYear(leave, schedule, holidays),
    );
  }

  const yearStart = `${selectedYear}-01-01`;
  const yearEnd = `${selectedYear}-12-31`;
  const inYear = allLeaves
    .filter((leave) => leave.startDate <= yearEnd && leave.endDate >= yearStart)
    .map((leave) => ({
      ...leave,
      displayQuantity: quantitiesByRequest.get(leave.id)?.get(selectedYear) ?? 0,
    }));

  // Les compteurs sont ventilés par année depuis le grand livre quand il
  // existe, sinon depuis le même moteur de durée que la pose. Une demande à
  // cheval sur le 31 décembre ne pèse donc que pour sa part dans chaque année.
  const consumedThisYear = inYear
    .filter((l) => l.status === 'APPROVED')
    .reduce((sum, l) => sum + (l.displayQuantity ?? 0), 0);
  const pendingThisYear = inYear
    .filter((l) => l.status === 'PENDING' || l.status === 'CHANGES_REQUESTED' || l.status === 'CANCELLATION_PENDING' || l.status === 'SHORTEN_PENDING')
    .reduce((sum, l) => sum + (l.displayQuantity ?? 0), 0);
  const totalAvailable = balances
    .filter((b) => b.leaveType.requiresBalance)
    .reduce((s, b) => s + b.summary.available, 0);

  // Les brouillons comptent comme des demandes « à venir » : invisibles
  // sinon, l'utilisateur ne pourrait jamais les reprendre.
  const futureStatuses = new Set(['DRAFT', 'APPROVED', 'PENDING', 'CHANGES_REQUESTED', 'CANCELLATION_PENDING', 'SHORTEN_PENDING']);
  const upcomingLeaves = inYear
    .filter((l) => futureStatuses.has(l.status) && l.endDate >= today)
    .sort((a, b) => a.startDate.localeCompare(b.startDate));
  const historyLeaves = inYear
    .filter((l) => !upcomingLeaves.includes(l))
    .sort((a, b) => b.startDate.localeCompare(a.startDate));

  // Les brouillons ne sont JAMAIS regroupés avec des demandes confirmées :
  // un brouillon est une action en attente, il doit rester visible directement
  // (le groupement le noierait dans un <details> fermé).
  const drafts = upcomingLeaves.filter((l) => l.status === 'DRAFT');
  const confirmed = upcomingLeaves.filter((l) => l.status !== 'DRAFT');

  const draftGroups = drafts.map((d) => ({
    startDate: d.startDate,
    endDate: d.endDate,
    requests: [d],
    workDays: Number(d.chargedQuantity),
  }));
  const upcomingGroups = [...draftGroups, ...groupConsecutiveLeaves(confirmed)].sort(
    (a, b) => a.startDate.localeCompare(b.startDate),
  );
  const historyGroups = groupConsecutiveLeaves(
    [...historyLeaves].sort((a, b) => a.startDate.localeCompare(b.startDate)),
  ).sort((a, b) => b.startDate.localeCompare(a.startDate));

  return (
    <div className="space-y-6 fade-up">
      <PageHeader
        title="Mes congés"
        subtitle="Vos absences à venir et votre historique, regroupés par périodes."
        actions={
          <>
            {permissions.has('balance.adjustment.request.self') && (
              <Link
                href="/mes-conges/ajustements"
                className="press inline-flex h-10 px-3.5 rounded-control border border-line bg-raised text-sm font-medium items-center gap-2 text-muted hover:text-fg"
              >
                <Scale className="h-4 w-4" aria-hidden />
                {features.balance_adjustments ? 'Corriger un solde' : 'Historique des ajustements'}
              </Link>
            )}
            {features.leave_requests && permissions.has('request.create.self') && <Link
              href="/poser"
              className="press inline-flex h-10 px-5 rounded-control bg-primary text-primary-fg font-medium text-sm items-center gap-2 hover:bg-primary-strong shadow-card"
            >
              <CalendarPlus className="h-4 w-4" aria-hidden />
              Poser un congé
            </Link>}
          </>
        }
      />

      <BalancePeriodNote date={balanceDate} config={balancePeriod.config} />
      {features.exports && <PersonalExports />}

      <section className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <Card className="p-5">
          <p className="text-xs font-semibold uppercase tracking-wide text-muted">Posés en {selectedYear}</p>
          <p className="mt-1.5 text-3xl font-semibold tabular tracking-tight">
            <AnimatedNumber value={consumedThisYear} />
            <span className="text-base font-normal text-muted"> j</span>
          </p>
        </Card>
        <Card className="p-5">
          <p className="text-xs font-semibold uppercase tracking-wide text-muted">En pré-validation</p>
          <p className="mt-1.5 text-3xl font-semibold tabular tracking-tight">
            <AnimatedNumber value={pendingThisYear} />
            <span className="text-base font-normal text-muted"> j</span>
          </p>
        </Card>
        <Card className="p-5">
          <p className="text-xs font-semibold uppercase tracking-wide text-muted">Disponibles</p>
          <p className="mt-1.5 text-3xl font-semibold tabular tracking-tight">
            <AnimatedNumber value={totalAvailable} />
            <span className="text-base font-normal text-muted"> j</span>
          </p>
        </Card>
      </section>

      {projections[0] && <ProjectionCard
        projection={projections[0]}
        teamProjectionScope={
          permissions.has('projection.view.team')
            ? permissions.has('request.view.all') ? 'organization' : 'team'
            : 'none'
        }
      />}

      {years.length > 0 && (
        <nav aria-label="Année civile des absences" className="flex flex-wrap items-center gap-2">
          {years.map((y) => (
            <Link
              key={y}
              href={y === currentYear ? '/mes-conges' : `/mes-conges?annee=${y}`}
              className={cn(
                'press inline-flex h-9 px-3.5 rounded-full text-sm font-medium border',
                y === selectedYear
                  ? 'bg-primary-soft border-primary text-primary-ink'
                  : 'bg-raised border-line text-muted hover:border-line-strong',
              )}
            >
              {y}
            </Link>
          ))}
        </nav>
      )}

      <MesCongesTabs
        upcomingCount={upcomingGroups.length}
        historyCount={historyGroups.length}
        initialTab={savedTab === 'upcoming' || savedTab === 'history' ? savedTab : undefined}
        upcoming={
          upcomingGroups.length === 0 ? (
            <Card>
              <EmptyState
                icon={<PartyPopper className="h-7 w-7 text-solar" aria-hidden />}
                title="Aucun congé à venir"
                description="Vos prochaines absences apparaîtront ici, regroupées quand elles sont consécutives."
                action={
                  features.leave_requests && permissions.has('request.create.self') && <Link href="/poser" className="press inline-flex h-10 px-4 rounded-control bg-primary text-primary-fg text-sm font-medium items-center gap-2">
                    Poser un congé
                  </Link>
                }
              />
            </Card>
          ) : (
            <div className="space-y-3">
              {upcomingGroups.map((g, idx) => (
                <GroupCard key={idx} group={g} today={today} selectedYear={selectedYear} highlight />
              ))}
            </div>
          )
        }
        history={
          historyGroups.length === 0 ? (
            <Card>
              <EmptyState title="Aucun historique cette année" description="Vos congés passés apparaîtront ici." />
            </Card>
          ) : (
            <div className="space-y-3">
              {historyGroups.map((g, idx) => (
                <GroupCard key={idx} group={g} today={today} selectedYear={selectedYear} />
              ))}
            </div>
          )
        }
      />
    </div>
  );
}

function GroupCard({
  group,
  today,
  selectedYear,
  highlight = false,
}: {
  group: { startDate: string; endDate: string; requests: LeaveRow[]; workDays: number };
  today: string;
  selectedYear: string;
  highlight?: boolean;
}) {
  const single = group.requests.length === 1;
  const first = group.requests[0];
  const daysUntil = diffDays(today, group.startDate);
  // Jours réellement imputés (demi-journées comprises), cohérent avec les soldes.
  const chargedDays = group.requests.reduce(
    (sum, request) => sum + (request.displayQuantity ?? Number(request.chargedQuantity)),
    0,
  );
  const crossesYear = group.requests.some(
    (request) => request.startDate.slice(0, 4) !== request.endDate.slice(0, 4),
  );

  return (
    <Card className={cn('p-0 overflow-hidden', highlight && 'border-primary-soft')}>
      {single ? (
        <Link href={`/demandes/${first.id}`} className="flex items-center gap-3 p-4 hover:bg-sunken/40 group">
          <span
            className="h-9 w-9 rounded-control inline-flex items-center justify-center shrink-0"
            style={{
              backgroundColor: `color-mix(in srgb, ${first.leaveType.color} 15%, transparent)`,
              color: first.leaveType.color,
            }}
            aria-hidden
          >
            <PartyPopper className="h-4.5 w-4.5" />
          </span>
          <div className="flex-1 min-w-0">
            <p className="font-medium first-letter:uppercase group-hover:text-primary-ink">{formatRangeFr(group.startDate, group.endDate)}</p>
            <p className="text-sm text-muted">
              {first.leaveType.label} · {formatDaysFr(chargedDays)}
              {crossesYear ? ` en ${selectedYear}` : ''}
              {highlight && daysUntil >= 0 && daysUntil <= 7 ? ` · dans ${daysUntil} j` : ''}
            </p>
          </div>
          <StatusBadge status={first.status as Status} context="leave" />
        </Link>
      ) : (
        <details className="group">
          <summary className="flex items-center gap-3 p-4 cursor-pointer list-none press hover:bg-sunken/40">
            <span
              className="h-2.5 w-2.5 rounded-full shrink-0"
              style={{ backgroundColor: first.leaveType.color }}
              aria-hidden
            />
            <div className="flex-1 min-w-0">
              <p className="font-medium first-letter:uppercase">{formatRangeFr(group.startDate, group.endDate)}</p>
              <p className="text-sm text-muted">
                {group.requests.length} demandes consécutives · {formatDaysFr(chargedDays)}
                {crossesYear ? ` en ${selectedYear}` : ''}
              </p>
            </div>
            <ChevronDown className="h-4 w-4 text-faint transition-transform group-open:rotate-180" aria-hidden />
          </summary>
          <div className="divide-y divide-line border-t border-line">
            {group.requests.map((r) => (
              <Link
                key={r.id}
                href={`/demandes/${r.id}`}
                className="flex items-center gap-3 px-4 py-2.5 hover:bg-sunken/40 group/row"
              >
                <span
                  className="h-2 w-2 rounded-full shrink-0"
                  style={{ backgroundColor: r.leaveType.color }}
                  aria-hidden
                />
                <div className="flex-1 min-w-0">
                  <p className="text-sm font-medium truncate group-hover/row:text-primary-ink first-letter:uppercase">
                    {formatRangeFr(r.startDate, r.endDate)}
                  </p>
                  <p className="text-xs text-muted">
                    {r.leaveType.label} · {formatDaysFr(r.displayQuantity ?? Number(r.chargedQuantity))}
                    {r.startDate.slice(0, 4) !== r.endDate.slice(0, 4) ? ` en ${selectedYear}` : ''}
                  </p>
                </div>
                <StatusBadge status={r.status as Status} context="leave" />
                <ArrowRight className="h-3.5 w-3.5 text-faint opacity-0 group-hover/row:opacity-100" aria-hidden />
              </Link>
            ))}
          </div>
        </details>
      )}
    </Card>
  );
}
