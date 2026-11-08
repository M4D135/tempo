import {
  CalendarClock,
  ChevronDown,
  CircleHelp,
  Coffee,
  History,
  Layers3,
  ShieldCheck,
  WalletCards,
} from 'lucide-react';
import { formatDaysFr, formatMediumFr, formatRangeFr } from '@/lib/dates';
import { avatarPropsFor } from '@/lib/avatar';
import { Avatar, Card, Pill, cn } from '@/components/ui';
import type {
  RestPlanningRule,
  RestPlanningState,
} from '@/server/domain/rest-planning';
import type { RestPlanningTeamMember } from '@/server/services/rest-planning';

const STATE_META: Record<
  RestPlanningState,
  { emoji: string; label: string; tone: 'neutral' | 'info' | 'success' }
> = {
  data_insufficient: { emoji: '🌱', label: 'Données à compléter', tone: 'neutral' },
  no_approved_break: { emoji: '🗓️', label: 'Rien d’approuvé à 90 j', tone: 'neutral' },
  short_breaks_only: { emoji: '🧩', label: 'Pauses courtes planifiées', tone: 'info' },
  continuous_break_planned: { emoji: '🏕️', label: 'Coupure continue planifiée', tone: 'info' },
  planned: { emoji: '☕', label: 'Planning renseigné', tone: 'info' },
};

const CONFIDENCE_LABEL = {
  insufficient: 'Données insuffisantes',
  limited: 'Lecture partielle',
  good: 'Données complètes',
} as const;

function memberName(member: RestPlanningTeamMember): string {
  return member.displayName ?? `${member.firstName} ${member.lastName}`;
}

function breakSummary(
  item: {
    leaveStart: string;
    leaveEnd: string;
    leaveDays: number;
    calendarDays: number;
    adjacentNonWorkingDays: number;
  } | null,
): { primary: string; secondary: string } {
  if (!item) return { primary: 'Non retrouvée', secondary: 'Dans la fenêtre de données connue' };
  return {
    primary: formatRangeFr(item.leaveStart, item.leaveEnd),
    secondary: `${formatDaysFr(item.leaveDays)} posé${item.leaveDays > 1 ? 's' : ''} · ${item.calendarDays} j de coupure civile`,
  };
}

function ruleTone(rule: RestPlanningRule): string {
  if (rule.tone === 'positive') return 'bg-success';
  if (rule.tone === 'info') return 'bg-info';
  if (rule.tone === 'unknown') return 'bg-warning';
  return 'bg-faint';
}

function pendingSummary(pending: RestPlanningTeamMember['planning']['pending']): string {
  const parts: string[] = [];
  if (pending.newRequestCount90 > 0) {
    parts.push(`${formatDaysFr(pending.requestedDays90)} demandés`);
  }
  if (pending.modificationCount90 > 0) {
    parts.push(
      `${pending.modificationCount90} modification${pending.modificationCount90 > 1 ? 's' : ''}`,
    );
  }
  return parts.length > 0 ? parts.join(' · ') : 'Aucune demande en attente';
}

function CompactFact({
  label,
  value,
  hint,
}: {
  label: string;
  value: string;
  hint?: string;
}) {
  return (
    <div className="min-w-0">
      <p className="text-[0.65rem] font-semibold uppercase tracking-wide text-faint">{label}</p>
      <p className="mt-0.5 text-sm font-semibold tabular truncate">{value}</p>
      {hint && <p className="mt-0.5 text-[0.68rem] text-muted truncate">{hint}</p>}
    </div>
  );
}

export function RestPlanningSelf({ member }: { member: RestPlanningTeamMember | null }) {
  if (!member) return null;
  const { planning } = member;
  const state = STATE_META[planning.state];
  const horizon90 = planning.horizons.find((horizon) => horizon.days === 90)!;

  return (
    <Card padded={false} className="overflow-hidden xl:col-span-12">
      <div className="grid gap-5 p-5 lg:grid-cols-[minmax(13rem,1fr)_minmax(0,2.4fr)] lg:items-center lg:px-6">
        <div className="flex items-center gap-3">
          <span
            className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-card border border-line bg-primary-soft text-xl"
            aria-hidden
          >
            {state.emoji}
          </span>
          <div className="min-w-0">
            <h2 className="text-sm font-semibold">Mes pauses, en un coup d’œil</h2>
            <div className="mt-1 flex flex-wrap items-center gap-2">
              <Pill tone={state.tone}>{state.label}</Pill>
              <span className="text-[0.68rem] text-muted">
                {CONFIDENCE_LABEL[planning.confidence]}
              </span>
            </div>
          </div>
        </div>

        <div className="grid grid-cols-2 gap-x-5 gap-y-4 sm:grid-cols-4">
          <CompactFact
            label="Dernière coupure"
            value={planning.lastSignificantBreak
              ? formatMediumFr(planning.lastSignificantBreak.leaveEnd)
              : 'Non retrouvée'}
            hint={planning.lastSignificantBreak
              ? `${formatDaysFr(planning.lastSignificantBreak.leaveDays)} posés`
              : `${planning.dataQuality.observedDays} j d’historique`}
          />
          <CompactFact
            label="Prochaine pause"
            value={planning.nextApprovedBreak
              ? formatMediumFr(planning.nextApprovedBreak.leaveStart)
              : 'Non planifiée'}
            hint={planning.nextApprovedBreak?.ongoing
              ? 'En cours'
              : planning.nextApprovedBreak
                ? `dans ${planning.nextApprovedBreak.daysUntilStart} j`
                : 'Congés approuvés'}
          />
          <CompactFact
            label="À 90 jours"
            value={formatDaysFr(horizon90.approvedDays)}
            hint={`${horizon90.breakCount} coupure${horizon90.breakCount > 1 ? 's' : ''} approuvée${horizon90.breakCount > 1 ? 's' : ''}`}
          />
          <CompactFact
            label="Disponible"
            value={planning.balance
              ? formatDaysFr(planning.balance.available)
              : 'Non disponible'}
            hint={planning.pending.requestCount90 > 0
              ? `${pendingSummary(planning.pending)}, à part`
              : 'Aucune demande en attente'}
          />
        </div>
      </div>

      <details className="group/self border-t border-line bg-sunken/25">
        <summary className="press flex cursor-pointer list-none items-center gap-2 px-5 py-3 text-xs font-medium text-muted hover:bg-sunken/55 lg:px-6 [&::-webkit-details-marker]:hidden">
          <CircleHelp className="h-3.5 w-3.5 text-primary-ink" aria-hidden />
          Comprendre ces repères
          <ChevronDown
            className="ml-auto h-3.5 w-3.5 transition-transform group-open/self:rotate-180"
            aria-hidden
          />
        </summary>
        <p className="border-t border-line px-5 py-3 text-xs leading-relaxed text-muted lg:px-6">
          Tempo regroupe les demi-journées de congés publics approuvés selon votre rythme de
          travail, avec les week-ends et fériés adjacents. Les demandes en attente restent à
          part. Aucun motif privé, donnée personnelle sans rapport, score ou classement n’est utilisé.
        </p>
      </details>
    </Card>
  );
}

export function RestPlanningTeam({ members }: { members: RestPlanningTeamMember[] }) {
  if (members.length === 0) return null;

  return (
    <Card padded={false} className="overflow-hidden xl:col-span-12">
      <div className="flex flex-col gap-3 border-b border-line bg-primary-soft/35 p-5 sm:flex-row sm:items-center sm:justify-between lg:px-6">
        <div className="flex items-start gap-3">
          <span
            className="relative inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-card border border-line bg-raised text-xl shadow-card"
            aria-hidden
          >
            ☕
            <span className="absolute -right-1 -top-1 text-xs">✨</span>
          </span>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-base font-semibold">Équilibre des pauses</h2>
              <Pill tone="neutral">
                {members.length} personne{members.length > 1 ? 's' : ''}
              </Pill>
            </div>
            <p className="mt-1 max-w-3xl text-xs leading-relaxed text-muted">
              Une lecture factuelle des congés approuvés, du rythme individuel et des soldes.
              Aucun score, classement ni conséquence RH.
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2 text-xs text-muted">
          <ShieldCheck className="h-4 w-4 text-success" aria-hidden />
          Motifs privés exclus
        </div>
      </div>

      <div className="divide-y divide-line">
        {members.map((member) => {
          const { planning } = member;
          const state = STATE_META[planning.state];
          const last = breakSummary(planning.lastSignificantBreak);
          const next = breakSummary(planning.nextApprovedBreak);
          const horizon90 = planning.horizons.find((horizon) => horizon.days === 90)!;

          return (
            <details key={member.id} className="group/member">
              <summary
                className="press grid cursor-pointer list-none items-center gap-4 border-l-[3px] px-4 py-4 hover:bg-sunken/45 sm:px-5 lg:grid-cols-[minmax(13rem,1.35fr)_minmax(8rem,.8fr)_minmax(8rem,.8fr)_minmax(7rem,.55fr)_auto] lg:px-6 [&::-webkit-details-marker]:hidden"
                style={{ borderLeftColor: member.avatarColor ?? 'var(--primary)' }}
              >
                <span className="flex min-w-0 items-center gap-3">
                  <Avatar {...avatarPropsFor(member)} size="md" />
                  <span className="min-w-0">
                    <span className="block text-sm font-semibold leading-snug">{memberName(member)}</span>
                    <span className="mt-1 hidden flex-wrap items-center gap-1.5 lg:flex">
                      <span aria-hidden>{state.emoji}</span>
                      <span className="text-xs text-muted">{state.label}</span>
                    </span>
                  </span>
                </span>
                <span className="hidden lg:block">
                  <CompactFact
                    label="Dernière coupure"
                    value={planning.lastSignificantBreak
                      ? formatMediumFr(planning.lastSignificantBreak.leaveEnd)
                      : 'Non retrouvée'}
                    hint={planning.lastSignificantBreak
                      ? `il y a ${planning.lastSignificantBreak.daysSinceEnd} j`
                      : CONFIDENCE_LABEL[planning.confidence]}
                  />
                </span>
                <span className="hidden lg:block">
                  <CompactFact
                    label="Prochaine pause"
                    value={planning.nextApprovedBreak
                      ? formatMediumFr(planning.nextApprovedBreak.leaveStart)
                      : 'Non planifiée'}
                    hint={planning.nextApprovedBreak?.ongoing
                      ? 'En cours'
                      : planning.nextApprovedBreak
                        ? `dans ${planning.nextApprovedBreak.daysUntilStart} j`
                        : 'Approuvée uniquement'}
                  />
                </span>
                <span className="hidden lg:block">
                  <CompactFact
                    label="À 90 jours"
                    value={formatDaysFr(horizon90.approvedDays)}
                    hint={`${horizon90.breakCount} coupure${horizon90.breakCount > 1 ? 's' : ''}`}
                  />
                </span>
                <span className="flex items-center justify-between gap-3 lg:justify-end">
                  <span className="lg:hidden">
                    <Pill tone={state.tone}>{state.label}</Pill>
                  </span>
                  <ChevronDown
                    className="h-4 w-4 shrink-0 text-faint transition-transform group-open/member:rotate-180"
                    aria-hidden
                  />
                  <span className="sr-only">Afficher le détail de {memberName(member)}</span>
                </span>
              </summary>

              <div className="bg-sunken/25 px-4 pb-5 pt-1 sm:px-5 lg:px-6">
                <div className="grid gap-3 py-4 sm:grid-cols-3">
                  {planning.horizons
                    .filter((horizon) => [30, 60, 90].includes(horizon.days))
                    .map((horizon) => (
                      <div key={horizon.days} className="rounded-control border border-line bg-raised p-3.5">
                        <p className="text-[0.68rem] font-semibold uppercase tracking-wide text-faint">
                          Dans {horizon.days} jours
                        </p>
                        <p className="mt-1 text-xl font-semibold tabular">
                          {horizon.approvedDays.toLocaleString('fr-FR')}
                          <span className="ml-1 text-xs font-normal text-muted">j approuvés</span>
                        </p>
                        <p className="mt-1 text-xs text-muted">
                          {horizon.breakCount} coupure{horizon.breakCount > 1 ? 's' : ''} · plus longue{' '}
                          {formatDaysFr(horizon.longestBreakDays)}
                        </p>
                      </div>
                    ))}
                </div>

                <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-4">
                  <div className="rounded-control border border-line bg-raised p-4">
                    <div className="flex items-center gap-2 text-muted">
                      <History className="h-4 w-4" aria-hidden />
                      <h3 className="text-xs font-semibold uppercase tracking-wide">Dernière coupure continue</h3>
                    </div>
                    <p className="mt-2 text-sm font-semibold first-letter:uppercase">{last.primary}</p>
                    <p className="mt-1 text-xs leading-relaxed text-muted">{last.secondary}</p>
                  </div>

                  <div className="rounded-control border border-line bg-raised p-4">
                    <div className="flex items-center gap-2 text-muted">
                      <CalendarClock className="h-4 w-4" aria-hidden />
                      <h3 className="text-xs font-semibold uppercase tracking-wide">Prochaine coupure approuvée</h3>
                    </div>
                    <p className="mt-2 text-sm font-semibold first-letter:uppercase">{next.primary}</p>
                    <p className="mt-1 text-xs leading-relaxed text-muted">{next.secondary}</p>
                  </div>

                  <div className="rounded-control border border-line bg-raised p-4">
                    <div className="flex items-center gap-2 text-muted">
                      <Layers3 className="h-4 w-4" aria-hidden />
                      <h3 className="text-xs font-semibold uppercase tracking-wide">Forme du planning</h3>
                    </div>
                    <p className="mt-2 text-sm font-semibold">
                      {planning.fragmentation.pattern === 'none' && 'Aucune coupure à 90 j'}
                      {planning.fragmentation.pattern === 'short_only' && 'Pauses courtes uniquement'}
                      {planning.fragmentation.pattern === 'mixed' && 'Courtes + continues'}
                      {planning.fragmentation.pattern === 'continuous' && 'Coupure continue'}
                    </p>
                    <p className="mt-1 text-xs leading-relaxed text-muted">
                      {planning.fragmentation.shortBreakCount90} courte{planning.fragmentation.shortBreakCount90 > 1 ? 's' : ''} ·{' '}
                      {planning.fragmentation.significantBreakCount90} continue{planning.fragmentation.significantBreakCount90 > 1 ? 's' : ''}
                    </p>
                  </div>

                  <div className="rounded-control border border-line bg-raised p-4">
                    <div className="flex items-center gap-2 text-muted">
                      <WalletCards className="h-4 w-4" aria-hidden />
                      <h3 className="text-xs font-semibold uppercase tracking-wide">Soldes & attente</h3>
                    </div>
                    <p className="mt-2 text-sm font-semibold tabular">
                      {planning.balance
                        ? `${planning.balance.available.toLocaleString('fr-FR')} j disponibles`
                        : 'Solde non disponible'}
                    </p>
                    <p className="mt-1 text-xs leading-relaxed text-muted">
                      {planning.balance && `${planning.balance.reserved.toLocaleString('fr-FR')} j réservés · `}
                      {pendingSummary(planning.pending)} · séparé du calcul approuvé
                    </p>
                  </div>
                </div>

                <div className="mt-3 grid gap-3 xl:grid-cols-[minmax(0,1fr)_18rem]">
                  <div className="rounded-control border border-line bg-raised p-4">
                    <h3 className="flex items-center gap-2 text-sm font-semibold">
                      <Coffee className="h-4 w-4 text-primary-ink" aria-hidden />
                      Faits et règles déclenchés
                    </h3>
                    <ul className="mt-3 grid gap-x-5 gap-y-3 sm:grid-cols-2">
                      {planning.rules.map((rule) => (
                        <li key={rule.code} className="flex items-start gap-2.5">
                          <span
                            className={cn('mt-1.5 h-2 w-2 shrink-0 rounded-full', ruleTone(rule))}
                            aria-hidden
                          />
                          <span>
                            <span className="block text-xs font-semibold">{rule.title}</span>
                            <span className="mt-0.5 block text-xs leading-relaxed text-muted">{rule.detail}</span>
                          </span>
                        </li>
                      ))}
                    </ul>
                  </div>

                  <aside className="rounded-control border border-line bg-raised p-4" aria-label="Qualité des données">
                    <div className="flex items-center justify-between gap-2">
                      <h3 className="text-sm font-semibold">Qualité des données</h3>
                      <Pill tone={planning.confidence === 'good' ? 'success' : 'neutral'}>
                        {CONFIDENCE_LABEL[planning.confidence]}
                      </Pill>
                    </div>
                    <dl className="mt-3 space-y-2 text-xs">
                      <div className="flex justify-between gap-3">
                        <dt className="text-muted">Historique connu</dt>
                        <dd className="font-medium tabular">{planning.dataQuality.observedDays} j</dd>
                      </div>
                      <div className="flex justify-between gap-3">
                        <dt className="text-muted">Rythme hebdomadaire</dt>
                        <dd className="font-medium tabular">
                          {planning.dataQuality.scheduleDaysPerWeek.toLocaleString('fr-FR')} j
                        </dd>
                      </div>
                      <div className="flex justify-between gap-3">
                        <dt className="text-muted">Planning individuel</dt>
                        <dd className="font-medium">
                          {planning.dataQuality.scheduleSource === 'configured' ? 'Configuré' : 'Standard'}
                        </dd>
                      </div>
                      <div className="flex justify-between gap-3">
                        <dt className="text-muted">Moteur</dt>
                        <dd className="font-mono font-medium">v{planning.engineVersion}</dd>
                      </div>
                    </dl>
                  </aside>
                </div>
              </div>
            </details>
          );
        })}
      </div>

      <details className="group/formula border-t border-line bg-raised">
        <summary className="press flex cursor-pointer list-none items-center gap-2 px-5 py-4 text-sm font-medium text-muted hover:bg-sunken/45 lg:px-6 [&::-webkit-details-marker]:hidden">
          <CircleHelp className="h-4 w-4 text-primary-ink" aria-hidden />
          Comment Tempo calcule cette vue
          <ChevronDown
            className="ml-auto h-4 w-4 transition-transform group-open/formula:rotate-180"
            aria-hidden
          />
        </summary>
        <div className="border-t border-line px-5 py-4 text-xs leading-relaxed text-muted lg:px-6">
          <p className="max-w-5xl">
            Formule v1.0.0 : Tempo transforme le rythme individuel en demi-journées, réunit les congés
            publics approuvés explicitement marqués « pause planifiée », puis regroupe les créneaux sans travail entre eux.
            Les week-ends, fériés et jours non travaillés adjacents prolongent la coupure civile sans
            augmenter les jours posés. Les horizons 30/60/90 jours, la continuité, la fragmentation,
            le solde et l’ancienneté des données restent des dimensions séparées.
          </p>
          <p className="mt-2 max-w-5xl font-medium text-fg">
            Les demandes en attente ne modifient jamais les faits approuvés. Maladie, absences
            masquées ou sensibles, événements familiaux, motifs, commentaires, date de naissance,
            âge et performance ne sont jamais utilisés.
          </p>
        </div>
      </details>
    </Card>
  );
}
