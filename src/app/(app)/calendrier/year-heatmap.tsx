'use client';

import Link from 'next/link';
import { useState } from 'react';
import { LayoutGrid, Users } from 'lucide-react';
import { savePref } from '@/lib/save-pref';
import { diffDays } from '@/lib/dates';
import { Avatar, Card, cn } from '@/components/ui';
import type { YearMonthLayout } from '@/server/domain/calendar-year';
import type { RiskWindow } from '@/server/domain/risk-windows';
import type { CalendarHolidayMarker } from '@/server/domain/calendar-holidays';
import { PENDING_LEAVE_LABEL } from '@/server/domain/calendar-cells';
import { CalendarContextKey } from './calendar-markers';
import { TemporaryContractMarker } from '@/components/temporary-contract-marker';

export type YearMemberRow = {
  id: string;
  name: string;
  emoji: string | null;
  color: string | null;
  imageUrl: string | null;
  zoom: number;
  offsetX: number;
  offsetY: number;
  /** Un code par jour de la fenêtre (voir dayCode) : e, m, q, p, f, n, o. */
  states: string;
  /** Libellés fériés propres au calendrier du site de la personne. */
  holidays: [string, string][];
  /** Toujours faux si le lecteur n'est pas autorisé à voir ce statut. */
  temporaryContract?: boolean;
  groupName?: string;
};

export type YearTeamDay = {
  date: string;
  scheduled: number;
  away: number;
  /** Demandes en attente de pré-validation sur la demi-journée retenue. */
  tentative: number;
  schoolHoliday: boolean;
};

type MemberState = 'e' | 'm' | 'q' | 'p' | 'f' | 'n' | 'o';

const DAY_ORDER = ['lu', 'ma', 'me', 'je', 've', 'sa', 'di'];

// ── Légendes ───────────────────────────────────────────────────────────────

function MemberLegend({ showContract }: { showContract: boolean }) {
  return (
    <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted">
      <span><i className="inline-block h-2.5 w-2.5 rounded-sm bg-success-soft mr-1" /> Présent</span>
      <span><i className="inline-block h-2.5 w-2.5 rounded-sm bg-warning-soft ring-1 ring-inset ring-warning/40 mr-1" /> NV · demande {PENDING_LEAVE_LABEL}</span>
      <span><i className="inline-block h-2.5 w-2.5 rounded-sm bg-danger-soft mr-1" /> Absent (absence confirmée)</span>
      <span><i className="inline-block h-2.5 w-2.5 rounded-sm bg-sunken mr-1" /> Non travaillé</span>
      {showContract && <span><i className="mr-1 inline-block h-1.5 w-1.5 rounded-full border border-current" aria-hidden /> repère : contrat temporaire</span>}
    </div>
  );
}

function TeamLegend() {
  return (
    <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted">
      <span><i className="inline-block h-2.5 w-2.5 rounded-sm bg-success-soft mr-1" /> Tout le monde</span>
      <span><i className="inline-block h-2.5 w-2.5 rounded-sm bg-warning-soft mr-1" /> 1–49 % d’absents</span>
      <span><i className="inline-block h-2.5 w-2.5 rounded-sm bg-danger-soft mr-1" /> 50–79 % d’absents</span>
      <span><i className="inline-block h-2.5 w-2.5 rounded-sm bg-danger mr-1" /> 80 %+ d’absents</span>
      <span><i className="inline-block h-1.5 w-1.5 rounded-full bg-warning mr-1" /> NV · demandes {PENDING_LEAVE_LABEL}</span>
    </div>
  );
}

function RiskBadge({ severity }: { severity: RiskWindow['severity'] }) {
  const classes: Record<RiskWindow['severity'], string> = {
    haute: 'bg-danger-soft text-danger border-danger/30',
    moyenne: 'bg-warning-soft text-warning border-warning/30',
    faible: 'bg-info-soft text-info border-info/30',
  };
  return (
    <span className={cn(
      'inline-flex items-center rounded-full border px-2 py-0.5 text-[0.65rem] font-bold uppercase tracking-wide',
      classes[severity],
    )}>
      Risque {severity}
    </span>
  );
}

// ── Cellules ───────────────────────────────────────────────────────────────

function TeamCell({
  date,
  day,
  holiday,
  schoolHoliday,
  density,
  today,
  tabbable,
  dayHref,
}: {
  date: string;
  day: YearTeamDay | undefined;
  holiday: CalendarHolidayMarker | undefined;
  schoolHoliday: string | undefined;
  density: 'confort' | 'compacte';
  today: string;
  tabbable: boolean;
  dayHref: (date: string) => string;
}) {
  const scheduled = day?.scheduled ?? 0;
  const away = day?.away ?? 0;
  const tentative = day?.tentative ?? 0;
  const ratio = scheduled > 0 ? away / scheduled : 0;
  const operationalSummary = scheduled === 0
    ? 'Non travaillé'
    : `${away}/${scheduled} absent${away > 1 ? 's' : ''} (${Math.round(ratio * 100)} %)`
      + (tentative > 0 ? `, dont ${tentative} demande${tentative > 1 ? 's' : ''} ${PENDING_LEAVE_LABEL}` : '');
  const summary = operationalSummary
    + (holiday
      ? ` · Férié · ${holiday.label}${holiday.appliesToAll ? '' : ` (${holiday.userIds.length}/${holiday.totalMembers} personnes)`}`
      : '')
    + (schoolHoliday ? ` · Vacances scolaires · ${schoolHoliday}` : '');
  return (
    <Link
      href={dayHref(date)}
      title={`Le ${date.slice(8, 10)}/${date.slice(5, 7)} — ${summary}`}
      tabIndex={tabbable ? 0 : -1}
      data-date={date}
      data-holiday={holiday ? '' : undefined}
      data-holiday-partial={holiday && !holiday.appliesToAll ? '' : undefined}
      data-school-holiday={schoolHoliday ? '' : undefined}
      data-today={date === today ? '' : undefined}
      data-pending-leave={tentative > 0 ? '' : undefined}
      className={cn(
        'cal-day-marker cal-day-marker--tiny relative block overflow-hidden',
        density === 'confort' ? 'h-5 w-5 rounded-sm' : 'h-2.5 w-2.5 rounded-[2px]',
        holiday?.appliesToAll && scheduled === 0
          ? 'bg-solar-soft'
          : scheduled === 0
            ? 'bg-sunken/70'
            : ratio === 0
              ? 'bg-success-soft'
              : ratio < 0.5
                ? 'bg-warning-soft'
                : ratio < 0.8
                  ? 'bg-danger-soft'
                  : 'bg-danger',
      )}
    >
      {tentative > 0 && <span aria-hidden className="absolute bottom-0 right-0 h-1.5 w-1.5 rounded-full bg-warning ring-1 ring-raised" />}
    </Link>
  );
}

const MEMBER_LABELS: Record<MemberState, { text: string; className: string }> = {
  e: { text: 'Présent', className: 'bg-success-soft' },
  p: { text: `NV · demande ${PENDING_LEAVE_LABEL}`, className: 'bg-warning-soft ring-1 ring-inset ring-warning/40' },
  m: { text: 'Absent', className: 'bg-danger-soft' },
  q: { text: `Absent une demi-journée, et une demande ${PENDING_LEAVE_LABEL} sur l’autre`, className: 'bg-danger-soft ring-1 ring-inset ring-warning/60' },
  n: { text: 'Non travaillé', className: 'bg-sunken/60' },
  o: { text: 'Hors équipe', className: 'bg-sunken/30' },
  f: { text: 'Jour férié', className: 'bg-solar-soft' },
};

function MemberCell({
  state,
  date,
  holiday,
  schoolHoliday,
  density,
  today,
  tabbable,
  dayHref,
}: {
  state: MemberState;
  date: string;
  holiday: string | undefined;
  schoolHoliday: string | undefined;
  density: 'confort' | 'compacte';
  today: string;
  tabbable: boolean;
  dayHref: (date: string) => string;
}) {
  const label = MEMBER_LABELS[state] ?? MEMBER_LABELS.n;
  const text = state === 'f' && holiday ? `Férié · ${holiday}` : label.text;
  const extra = schoolHoliday ? ` · vacances scolaires · ${schoolHoliday}` : '';
  return (
    <Link
      href={dayHref(date)}
      title={`Le ${date.slice(8, 10)}/${date.slice(5, 7)} — ${text}${extra}`}
      tabIndex={tabbable ? 0 : -1}
      data-date={date}
      data-holiday={holiday ? '' : undefined}
      data-school-holiday={schoolHoliday ? '' : undefined}
      data-today={date === today ? '' : undefined}
      data-pending-leave={state === 'p' || state === 'q' ? '' : undefined}
      className={cn(
        'cal-day-marker cal-day-marker--tiny relative block overflow-hidden',
        density === 'confort' ? 'h-5 w-5 rounded-sm' : 'h-3.5 w-3.5 rounded-[2px]',
        label.className,
      )}
    >
      {(state === 'p' || state === 'q') && <span className="absolute inset-0 flex items-center justify-center text-[8px] font-bold text-fg" aria-hidden>NV</span>}
    </Link>
  );
}

/** Jours atteignables au clavier. Flèches gauche/droite : jour précédent ou
 * suivant ; haut/bas : semaine précédente ou suivante ; Début et Fin :
 * premier et dernier jour du mois. */
const DAY_STEPS: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 };
function shiftDate(date: string, days: number) {
  const value = new Date(`${date}T12:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}
function moveDayFocus(event: React.KeyboardEvent<HTMLElement>) {
  const target = event.target instanceof HTMLElement ? event.target : null;
  const date = target?.dataset.date;
  if (!date) return;
  const nextMonthFirst = shiftDate(`${date.slice(0, 8)}01`, 40).slice(0, 8) + '01';
  const next = event.key in DAY_STEPS ? shiftDate(date, DAY_STEPS[event.key]!)
    : event.key === 'Home' ? `${date.slice(0, 8)}01`
      : event.key === 'End' ? shiftDate(nextMonthFirst, -1) : null;
  if (!next) return;
  const cell = event.currentTarget.querySelector<HTMLElement>(`[data-date="${next}"]`);
  if (!cell) return;
  event.preventDefault();
  cell.focus();
}

// ── Mois ───────────────────────────────────────────────────────────────────

function MonthBlock({
  month,
  weeks,
  today,
  header,
  children,
}: {
  month: string;
  weeks: string[][];
  today: string;
  header: string;
  children: (cell: string, index: number) => React.ReactNode;
}) {
  return (
    <section
      aria-label={`${header} ${month}`}
      className="rounded-control border border-line bg-raised p-2"
    >
      <header className="flex items-center justify-between px-0.5 pb-1.5">
        <h3 className="text-xs font-semibold first-letter:uppercase">{header}</h3>
        <span className="text-[0.6rem] text-faint tabular">{month}</span>
      </header>
      <div className="space-y-[3px]">
        <div className="grid grid-cols-7 gap-[3px]">
          {DAY_ORDER.map((day) => (
            <span key={day} className="text-center text-[0.55rem] font-medium text-faint">
              {day}
            </span>
          ))}
        </div>
        {weeks.map((week, weekIndex) => (
          <div key={weekIndex} className="grid grid-cols-7 gap-[3px]">
            {week.map((cell, index) => children(cell, index))}
          </div>
        ))}
      </div>
      <div className="mt-1.5 border-t border-line/70 pt-1 text-[0.6rem] tabular text-faint">
        {today.startsWith(month) ? `${today.slice(8, 10)} = aujourd’hui` : `${month.slice(5, 7)}/${month.slice(0, 4)}`}
      </div>
    </section>
  );
}

// ── Carte de chaleur ───────────────────────────────────────────────────────

/**
 * Carte de chaleur d'une période quelconque : un bloc par mois de la fenêtre
 * (une semaine donne un bloc partiel). Mode équipe (part d'absents par jour)
 * ou mode personne, fenêtres à risque, fériés et vacances scolaires.
 */
export function CalendarYearHeatmap({
  periodLabel,
  months,
  windowStart,
  teamName,
  memberRows,
  holidayMarkers,
  schoolHolidayByDate,
  monthTitles,
  today,
  teamDays,
  riskWindows,
  initialMode,
  initialDensity,
  dayHrefBase,
  coverageMode,
  showContractLegend,
}: {
  periodLabel: string;
  months: YearMonthLayout[];
  windowStart: string;
  teamName: string;
  memberRows: YearMemberRow[];
  holidayMarkers: CalendarHolidayMarker[];
  schoolHolidayByDate: [string, string][];
  monthTitles: Record<string, string>;
  today: string;
  teamDays: YearTeamDay[];
  riskWindows: RiskWindow[];
  initialMode: 'equipe' | 'membres';
  initialDensity: 'confort' | 'compacte';
  /** Lien de la vue affichée, sans jour : le jour cliqué y est ajouté. */
  dayHrefBase: string;
  coverageMode: 'OFF' | 'WARN' | 'BLOCK';
  showContractLegend: boolean;
}) {
  const [density, setDensity] = useState<'confort' | 'compacte'>(initialDensity);
  const [mode, setMode] = useState<'equipe' | 'membres'>(initialMode);
  const [selectedMember, setSelectedMember] = useState<string>(memberRows[0]?.id ?? '');
  const holidays = new Map(holidayMarkers.map((marker) => [marker.date, marker]));
  const schoolHolidays = new Map(schoolHolidayByDate);
  const teamDayByDate = new Map(teamDays.map((day) => [day.date, day]));
  const dayHref = (date: string) => `${dayHrefBase}&jour=${date}#detail-jour`;
  // Une case par mois reste dans l'ordre de tabulation (aujourd'hui s'il y est) ;
  // les flèches parcourent ensuite les jours.
  const tabbableDates = new Set(months.map((block) => {
    const dates = block.weeks.flat().filter(Boolean);
    return dates.includes(today) ? today : dates[0]!;
  }));

  const switchDensity = (next: 'confort' | 'compacte') => {
    setDensity(next);
    void savePref('cal:annee:densite', next);
  };
  const switchMode = (next: 'equipe' | 'membres') => {
    setMode(next);
    void savePref('cal:annee:mode', next);
  };

  const member = mode === 'membres'
    ? memberRows.find((candidate) => candidate.id === selectedMember) ?? memberRows[0] ?? null
    : null;
  const memberHolidays = new Map(member?.holidays ?? []);
  const memberState = (date: string): MemberState => (member?.states[diffDays(windowStart, date)] ?? 'o') as MemberState;
  const countOf = (states: string, codes: string) => [...states].filter((state) => codes.includes(state)).length;
  const groupNames = [...new Set(memberRows.map((row) => row.groupName ?? 'Membres'))];
  const blank = (index: number) => <span key={`blank-${index}`} className={cn('block', density === 'confort' ? 'h-5 w-5' : 'h-2.5 w-2.5')} aria-hidden />;

  return (
    <div className="space-y-4" onKeyDown={moveDayFocus}>
      {riskWindows.length > 0 && (
        <section
          aria-label="Fenêtres à risque détectées"
          className="rounded-card border border-coral/30 bg-coral-soft/40 p-3.5 sm:p-4"
        >
          <div className="flex items-start gap-3">
            <span className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-control bg-raised text-coral shadow-card">
              <LayoutGrid className="h-4 w-4" aria-hidden />
            </span>
            <div className="min-w-0 space-y-2">
              <div>
                <h2 className="text-sm font-semibold">
                  {riskWindows.length} fenêtre{riskWindows.length > 1 ? 's' : ''} à risque sur la période
                </h2>
                <p className="text-xs text-muted">
                  Concentration d’absences croisée avec les vacances scolaires et la couverture
                  minimale{coverageMode === 'OFF' ? ' (aucun seuil d’équipe actif)' : ''}.
                  Aide à décider : renforcement, recrutement, répartition des refus.
                </p>
              </div>
              <div className="grid gap-2 md:grid-cols-2 xl:grid-cols-3">
                {riskWindows.map((risk) => (
                  <div
                    key={`${risk.start}-${risk.end}`}
                    className="flex items-start gap-2 rounded-control border border-line bg-raised p-2.5"
                  >
                    <div className="min-w-0 flex-1">
                      <p className="flex flex-wrap items-center gap-1.5 text-xs font-semibold">
                        <span className="tabular">
                          {risk.start.slice(8, 10)}/{risk.start.slice(5, 7)} → {risk.end.slice(8, 10)}/{risk.end.slice(5, 7)}/{risk.end.slice(0, 4)}
                        </span>
                        <RiskBadge severity={risk.severity} />
                      </p>
                      <p className="mt-1 text-xs leading-relaxed text-muted">
                        {risk.reasons.join(' · ')}
                      </p>
                      {risk.belowMinimumDays > 0 && (
                        <p className="mt-0.5 text-[0.65rem] text-warning">
                          Couverture minimale non atteinte {risk.belowMinimumDays} jour{risk.belowMinimumDays > 1 ? 's' : ''}.
                        </p>
                      )}
                    </div>
                    <Link
                      href={dayHref(risk.start)}
                      className="press h-8 shrink-0 rounded-control border border-line bg-sunken px-2.5 inline-flex items-center text-xs font-medium text-muted hover:text-fg"
                      aria-label={`Voir le détail du ${risk.start.slice(8, 10)}/${risk.start.slice(5, 7)}`}
                    >
                      Voir
                    </Link>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </section>
      )}

      {/* Contrôles (écran seulement — l'impression garde la substance) */}
      <Card className="p-3 print:hidden">
        <div className="flex flex-wrap items-center gap-2">
          <span className="rounded-full border border-line bg-sunken/60 px-2.5 py-1 text-xs font-medium text-muted first-letter:uppercase">
            {periodLabel} · {teamName}
          </span>
          <div className="ml-auto flex flex-wrap items-center gap-2">
            <div
              className="inline-flex h-9 items-center rounded-control border border-line bg-raised p-0.5"
              role="tablist"
              aria-label="Mode d’affichage"
            >
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'equipe'}
                aria-label="Équipe"
                onClick={() => switchMode('equipe')}
                className={cn(
                  'press h-7 rounded-[0.4rem] px-2.5 inline-flex items-center gap-1.5 text-xs font-semibold',
                  mode === 'equipe' ? 'bg-primary text-primary-fg' : 'text-muted hover:text-fg',
                )}
              >
                <LayoutGrid className="h-3.5 w-3.5" aria-hidden />
                <span className="hidden sm:inline">Équipe</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'membres'}
                aria-label="Membres"
                onClick={() => switchMode('membres')}
                className={cn(
                  'press h-7 rounded-[0.4rem] px-2.5 inline-flex items-center gap-1.5 text-xs font-semibold',
                  mode === 'membres' ? 'bg-primary text-primary-fg' : 'text-muted hover:text-fg',
                )}
              >
                <Users className="h-3.5 w-3.5" aria-hidden />
                <span className="hidden sm:inline">Membres</span>
              </button>
            </div>
            <div
              className="inline-flex h-9 items-center rounded-control border border-line bg-raised p-0.5"
              role="group"
              aria-label="Densité de la grille"
            >
              <button
                type="button"
                aria-pressed={density === 'confort'}
                onClick={() => switchDensity('confort')}
                className={cn(
                  'press h-7 rounded-[0.4rem] px-2.5 text-xs font-semibold',
                  density === 'confort' ? 'bg-primary text-primary-fg' : 'text-muted hover:text-fg',
                )}
              >
                Confort
              </button>
              <button
                type="button"
                aria-pressed={density === 'compacte'}
                onClick={() => switchDensity('compacte')}
                className={cn(
                  'press h-7 rounded-[0.4rem] px-2.5 text-xs font-semibold',
                  density === 'compacte' ? 'bg-primary text-primary-fg' : 'text-muted hover:text-fg',
                )}
              >
                Compacte
              </button>
            </div>
          </div>
        </div>
        {mode === 'membres' && memberRows.length > 1 && (
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <label className="flex items-center gap-2 text-xs font-medium text-muted">
              Personne
              <select
                value={member?.id ?? ''}
                onChange={(event) => setSelectedMember(event.target.value)}
                className="h-8 max-w-[14rem] rounded-control border border-line bg-raised px-2 text-sm font-medium"
              >
                {groupNames.length > 1
                  ? groupNames.map((groupName) => (
                      <optgroup key={groupName} label={groupName}>
                        {memberRows.filter((row) => (row.groupName ?? 'Membres') === groupName).map((row) => (
                          <option key={row.id} value={row.id}>{row.name}</option>
                        ))}
                      </optgroup>
                    ))
                  : memberRows.map((row) => <option key={row.id} value={row.id}>{row.name}</option>)}
              </select>
            </label>
          </div>
        )}
      </Card>

      <div className="rounded-control border border-line bg-raised px-3 py-2.5">
        <CalendarContextKey detailed />
      </div>

      {mode === 'equipe' && (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 2xl:grid-cols-3 print:grid-cols-2 print:gap-2">
          {months.map((monthBlock) => (
            <MonthBlock
              key={monthBlock.month}
              month={monthBlock.month}
              weeks={monthBlock.weeks}
              today={today}
              header={monthTitles[monthBlock.month] ?? monthBlock.month}
            >
              {(cell, index) => {
                if (!cell) return blank(index);
                return (
                  <TeamCell
                    key={cell}
                    date={cell}
                    day={teamDayByDate.get(cell)}
                    holiday={holidays.get(cell)}
                    schoolHoliday={schoolHolidays.get(cell)}
                    density={density}
                    today={today}
                    tabbable={tabbableDates.has(cell)}
                    dayHref={dayHref}
                  />
                );
              }}
            </MonthBlock>
          ))}
        </div>
      )}

      {mode === 'membres' && member && (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-2.5 rounded-control border border-line bg-raised px-3 py-2">
            <Avatar
              name={member.name}
              emoji={member.emoji}
              color={member.color ?? undefined}
              imageUrl={member.imageUrl}
              zoom={member.zoom}
              offsetX={member.offsetX}
              offsetY={member.offsetY}
              size="sm"
            />
            <p className="flex items-center gap-1 text-sm font-semibold">
              {member.name}
              <TemporaryContractMarker temporary={member.temporaryContract} />
            </p>
            <span className="ml-auto text-xs text-muted">
              {(() => {
                const absent = countOf(member.states, 'mq');
                const pending = countOf(member.states, 'pq');
                return `${absent} jour${absent > 1 ? 's' : ''} d’absence · ${pending} jour${pending > 1 ? 's' : ''} avec une demande ${PENDING_LEAVE_LABEL}`;
              })()}
            </span>
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 2xl:grid-cols-3 print:grid-cols-2 print:gap-2">
            {months.map((monthBlock) => (
              <MonthBlock
                key={monthBlock.month}
                month={monthBlock.month}
                weeks={monthBlock.weeks}
                today={today}
                header={monthTitles[monthBlock.month] ?? monthBlock.month}
              >
                {(cell, index) => {
                  if (!cell) return blank(index);
                  return (
                    <MemberCell
                      key={cell}
                      state={memberState(cell)}
                      date={cell}
                      holiday={memberHolidays.get(cell)}
                      schoolHoliday={schoolHolidays.get(cell)}
                      density={density}
                      today={today}
                      tabbable={tabbableDates.has(cell)}
                      dayHref={dayHref}
                    />
                  );
                }}
              </MonthBlock>
            ))}
          </div>
          <MemberLegend showContract={showContractLegend} />
        </div>
      )}
      {mode === 'membres' && !member && (
        <p className="text-sm text-muted">Aucune personne à afficher avec ces filtres.</p>
      )}

      {mode === 'equipe' && <TeamLegend />}

      <p className="text-xs text-faint">
        Une case = une journée. Survolez une case pour le détail (effectif planifié, absents, demandes
        {' '}{PENDING_LEAVE_LABEL}, fériés, vacances scolaires). Cliquez une case pour ouvrir le détail du jour.
      </p>
    </div>
  );
}
