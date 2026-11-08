// Briques de rendu partagées par les formes du calendrier (composants serveur).

import Link from 'next/link';
import { Plus, Smartphone } from 'lucide-react';
import { Avatar, cn } from '@/components/ui';
import { TemporaryContractMarker } from '@/components/temporary-contract-marker';
import { PendingLeaveMarker } from '@/components/pending-leave-marker';
import { teamEventPartLabel } from '@/lib/team-event-presentation';
import { halfCode, PENDING_LEAVE_LABEL, pendingLeaveLabel } from '@/server/domain/calendar-cells';
import type { CalendarHolidayMarker } from '@/server/domain/calendar-holidays';
import type { CalendarChoice } from '@/server/domain/calendar-display';
import type { CalendarAbsence, CalendarData, CalendarHalfCell, CalendarRow, CalendarTeamEventOccurrence } from './calendar-data';
import { CalendarContextKey } from './calendar-markers';
import styles from './calendar-grid.module.css';

/** Ce dont chaque forme a besoin, en plus des données. */
export interface CalendarViewProps {
  data: CalendarData;
  choice: CalendarChoice;
  dayHref: (date: string) => string;
  weekHref: (date: string) => string;
  recordHref: (memberId: string) => string;
  /** Même fenêtre en Liste : repli proposé sur petit écran. */
  listHref: string;
}

export const WEEKDAY_SHORT_FMT = new Intl.DateTimeFormat('fr-FR', { timeZone: 'UTC', weekday: 'short' });
export const DAY_FULL_FMT = new Intl.DateTimeFormat('fr-FR', { timeZone: 'UTC', weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
export const DAY_LONG_FMT = new Intl.DateTimeFormat('fr-FR', { timeZone: 'UTC', weekday: 'long', day: 'numeric', month: 'long' });

export function utcDate(date: string): Date {
  return new Date(`${date}T00:00:00Z`);
}

export function collectiveHolidayLabel(holiday: CalendarHolidayMarker): string {
  if (holiday.appliesToAll || holiday.totalMembers === 0) return holiday.label;
  return `${holiday.label} (${holiday.userIds.length}/${holiday.totalMembers} personnes)`;
}

export function plural(count: number, singular: string, pluralForm = `${singular}s`): string {
  return `${count.toLocaleString('fr-FR')} ${count > 1 ? pluralForm : singular}`;
}

/** Libellé d'une demi-journée sans répéter la personne (l'en-tête de ligne la donne). */
export function halfStateLabel(cell: CalendarHalfCell): string {
  switch (cell.state) {
    case 'outside_membership':
      return 'hors équipe';
    case 'not_scheduled':
      return cell.holiday ? `férié (${cell.holiday})` : 'non travaillé';
    case 'present':
      return 'présent';
    case 'tentative':
      return cell.absence
        ? `présent, ${cell.absence.label} ${pendingLeaveLabel(cell.absence.status)}`
        : `présent, demande ${PENDING_LEAVE_LABEL}`;
    case 'away': {
      const absence = cell.absence;
      if (!absence) return 'absent';
      if (absence.status === 'CANCELLATION_PENDING') return `${absence.label}, annulation en attente`;
      if (absence.status === 'SHORTEN_PENDING') return `${absence.label}, réduction en attente`;
      return absence.label;
    }
  }
}

/** Libellé d'une journée : une seule mention si matin et après-midi sont identiques. */
export function dayCellLabel(morning: CalendarHalfCell, afternoon: CalendarHalfCell): string {
  const m = halfStateLabel(morning);
  const a = halfStateLabel(afternoon);
  const label = m === a ? m : `matin : ${m} · après-midi : ${a}`;
  return label.charAt(0).toUpperCase() + label.slice(1);
}

/** Couleur d'une case quand elle diffère de celle de la ligne (couleur du type d'absence). */
export function cellColorStyle(row: CalendarRow, ...cells: CalendarHalfCell[]): React.CSSProperties | undefined {
  if (row.member.avatarColor) return undefined;
  const color = cells.find((cell) => cell.absence?.color)?.absence?.color;
  return color ? ({ '--c': color } as React.CSSProperties) : undefined;
}

/**
 * Codes d'une ligne pour les vues longues : deux lettres par jour, libellés
 * seulement pour les jours d'absence, de demande ou de férié, et couleurs du
 * type d'absence seulement quand la personne n'a pas de couleur propre.
 */
export function rowDayCodes(data: CalendarData, row: CalendarRow) {
  let codes = '';
  const labels: Record<number, string> = {};
  const colors: Record<number, string> = {};
  data.window.days.forEach((date, index) => {
    const morning = data.cell(row, date, 'MORNING');
    const afternoon = data.cell(row, date, 'AFTERNOON');
    codes += halfCode(morning.state) + halfCode(afternoon.state);
    if (morning.absence || afternoon.absence || morning.holiday || afternoon.holiday) {
      labels[index] = dayCellLabel(morning, afternoon);
    }
    const color = row.member.avatarColor ? null : (morning.absence ?? afternoon.absence)?.color;
    if (color) colors[index] = color;
  });
  return { codes, labels, colors };
}

export function rowColorStyle(row: CalendarRow): React.CSSProperties | undefined {
  return row.member.avatarColor ? ({ '--c': row.member.avatarColor } as React.CSSProperties) : undefined;
}

/** Nom, avatar, repères discrets et lien d'enregistrement d'une ligne. */
export function MemberLabel({
  row,
  data,
  recordHref,
  dense = false,
}: {
  row: CalendarRow;
  data: CalendarData;
  recordHref: (memberId: string) => string;
  dense?: boolean;
}) {
  const { member } = row;
  return (
    <span className="flex min-w-0 items-center gap-2">
      <Avatar
        name={member.name}
        emoji={member.avatarEmoji}
        color={member.avatarColor ?? undefined}
        imageUrl={member.imageUrl}
        zoom={member.avatarZoom}
        offsetX={member.avatarOffsetX}
        offsetY={member.avatarOffsetY}
        size="xs"
        className={dense ? 'hidden sm:inline-flex' : undefined}
      />
      <span className="min-w-0 flex-1">
        <span className={cn('flex min-w-0 items-center text-sm font-medium', data.todayTone(row))}>
          <span className="truncate">{member.name}</span>
          <TemporaryContractMarker temporary={member.temporaryContract} />
        </span>
        {row.alsoIn.length > 0 && (
          <span className="block truncate text-[0.65rem] font-normal text-muted">aussi : {row.alsoIn.join(', ')}</span>
        )}
      </span>
      {data.recordable.has(member.id) && (
        <Link
          href={recordHref(member.id)}
          aria-label={`Enregistrer un congé pour ${member.name}`}
          className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted hover:bg-sunken hover:text-primary-ink print:hidden"
        >
          <Plus className="h-4 w-4" aria-hidden />
        </Link>
      )}
    </span>
  );
}

export function TeamEventChip({ item, date, compact = false }: { item: CalendarTeamEventOccurrence; date: string; compact?: boolean }) {
  const part = teamEventPartLabel(item, date);
  return (
    <span
      role="note"
      title={`${item.typeEmoji} ${item.title} · ${item.teamName} · ${part}`}
      className={cn(
        'inline-flex min-w-0 items-center gap-1 rounded-md border font-semibold',
        compact ? 'w-full max-w-full px-1 py-0.5 text-[0.65rem]' : 'px-2 py-1 text-xs',
      )}
      style={{
        borderColor: `color-mix(in srgb, ${item.typeColor} 34%, var(--border))`,
        backgroundColor: `color-mix(in srgb, ${item.typeColor} 16%, var(--bg-raised))`,
        color: `color-mix(in srgb, ${item.typeColor} 72%, var(--fg))`,
      }}
    >
      <span aria-hidden>{item.typeEmoji}</span>
      <span className="truncate">{item.title}</span>
    </span>
  );
}

/** Pastille d'absence (Calendrier, Liste) : le repère contrat reste hors de la zone tronquée. */
export function AbsenceChip({ absence, partLabel, showMarker }: { absence: CalendarAbsence; partLabel: string | null; showMarker: boolean }) {
  const description = `${absence.userName} — ${absence.label}${partLabel ? `, ${partLabel}` : ''}${absence.pending ? `, ${pendingLeaveLabel(absence.status)}` : ''}`;
  return (
    <div
      title={description}
      className={cn(
        'flex min-w-0 items-center gap-1 rounded-md px-1 py-0.5 text-[0.65rem] font-medium',
        absence.pending && 'border border-dashed border-line-strong',
      )}
      style={{
        backgroundColor: absence.color
          ? `color-mix(in srgb, ${absence.color} ${absence.pending ? 12 : 22}%, var(--bg-raised))`
          : 'var(--bg-sunken)',
      }}
    >
      {absence.pending && <PendingLeaveMarker status={absence.status} />}
      <span className="min-w-0 truncate" aria-hidden>
        {absence.userName.split(' ')[0]}{partLabel ? ` · ${partLabel}` : ''}
      </span>
      {showMarker && <TemporaryContractMarker temporary />}
      <span className="sr-only">{description}</span>
    </div>
  );
}

/** Message affiché sur petit écran pour les formes larges, avec le repli vers la Liste. */
export function WideViewMobileNotice({ listHref }: { listHref: string }) {
  return (
    <p className="flex items-start gap-2 border-b border-line bg-info-soft/40 px-4 py-2 text-xs text-fg sm:hidden print:hidden" role="note">
      <Smartphone className="mt-0.5 h-3.5 w-3.5 shrink-0 text-info" aria-hidden />
      <span>
        Sur petit écran, faites défiler le tableau de côté, ou{' '}
        <Link href={listHref} className="font-semibold text-primary-ink underline">passez en Liste</Link>
        {' '}pour lire la même période jour par jour.
      </span>
    </p>
  );
}

/** Légende commune : couleurs, coupe matin/après-midi, NV, contrat temporaire, repères. */
export function CalendarLegend({
  data,
  split = 'none',
  showToday = true,
  className,
}: {
  data: CalendarData;
  /** none : cases entières ; vertical : matin en haut ; horizontal : matin à gauche. */
  split?: 'none' | 'vertical' | 'horizontal';
  showToday?: boolean;
  className?: string;
}) {
  const splitClass = split === 'horizontal' ? styles.splitRow : styles.split;
  return (
    <div className={cn('flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-muted', styles.cells, splitClass, className)}>
      <span><i aria-hidden className={styles.swatch} data-s="aa" /> Absence confirmée (couleur de la personne)</span>
      <span><PendingLeaveMarker /> <i aria-hidden className={styles.swatch} data-s="tt" /> NV = demande {PENDING_LEAVE_LABEL} (y compris renvoyée pour modification) — la personne reste comptée présente</span>
      {split !== 'none' && (
        <span><i aria-hidden className={styles.swatch} data-s="ae" /> {split === 'horizontal' ? 'Gauche = matin, droite = après-midi' : 'Haut = matin, bas = après-midi'}</span>
      )}
      <span><i aria-hidden className={styles.swatch} data-s="nn" /> Non travaillé</span>
      <span><i aria-hidden className={styles.swatch} data-s="oo" /> Hors équipe sur ces dates</span>
      {showToday && <span><i aria-hidden className="mr-1 inline-block h-2.5 w-2.5 rounded-sm bg-primary-soft ring-1 ring-primary/30" /> Aujourd’hui</span>}
      {data.canSeeContract && (
        <span><i aria-hidden className="mr-1 inline-block h-1.5 w-1.5 rounded-full border border-current" /> repère : contrat temporaire</span>
      )}
      <CalendarContextKey />
      <span>🎂 Anniversaire · 📅 Moment d’équipe</span>
    </div>
  );
}

/**
 * Absences visibles d'un jour pour les formes sans lignes de personnes
 * (Calendrier, Liste) : une seule entrée par personne, la confirmée primant
 * toujours sur une demande en attente.
 */
export function dayAbsences(data: CalendarData, date: string): CalendarAbsence[] {
  const byUser = new Map<string, CalendarAbsence>();
  for (const absence of data.absencesByDate.get(date) ?? []) {
    const current = byUser.get(absence.userId);
    if (!current || (current.pending && !absence.pending)) byUser.set(absence.userId, absence);
  }
  return [...byUser.values()].sort((a, b) =>
    Number(a.pending) - Number(b.pending) || a.userName.localeCompare(b.userName, 'fr'));
}

export function dayPendingCount(absences: readonly CalendarAbsence[]): number {
  return absences.filter((absence) => absence.pending).length;
}
