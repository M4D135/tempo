// Frise des absences à venir : une ligne par collaborateur, barre positionnée
// au jour près (demi-journées prises en compte), couleurs par statut.

import { formatMediumFr, formatRangeFr } from '@/lib/dates';
import { cn } from '@/components/ui';

export interface AbsenceTimelineRow {
  id: string;
  memberName: string;
  startDate: string;
  endDate: string;
  status: 'PENDING' | 'APPROVED' | 'CANCELLATION_PENDING' | 'SHORTEN_PENDING';
  label: string; // déjà masqué si nécessaire (« Absent » pour les types privés)
  color: string | null; // null = masqué
}

export interface AbsenceTimelineDay {
  date: string;
  weekday: number;
  isToday: boolean;
}

const STATUS_STYLE: Record<AbsenceTimelineRow['status'], { fill: string; note: string }> = {
  APPROVED: { fill: 'solid', note: 'Pré-validé' },
  PENDING: { fill: 'striped', note: 'En attente' },
  CANCELLATION_PENDING: { fill: 'faint', note: 'Annulation demandée' },
  SHORTEN_PENDING: { fill: 'faint', note: 'Raccourcissement demandé' },
};

export function AbsenceTimeline({
  days,
  rows,
}: {
  days: AbsenceTimelineDay[];
  rows: AbsenceTimelineRow[];
}) {
  if (days.length === 0 || rows.length === 0) return null;
  const windowStart = days[0].date;
  const windowEnd = days[days.length - 1].date;
  const total = days.length;

  const positionOf = (date: string) => (
    (new Date(`${date}T00:00:00Z`).getTime() - new Date(`${windowStart}T00:00:00Z`).getTime())
    / 86_400_000
  );

  return (
    <div className="space-y-1">
      {/* En-tête : grille des jours, week-ends et aujourd'hui marqués */}
      <div className="grid grid-cols-[minmax(9rem,14rem)_1fr] gap-3 items-end">
        <p className="text-[0.65rem] font-semibold uppercase tracking-wide text-faint pb-1">
          Collaborateur
        </p>
        <div className="relative h-5">
          {days.map((day, index) => (
            <span
              key={day.date}
              className={cn(
                'absolute top-0 text-[0.62rem] tabular text-center',
                day.isToday ? 'font-bold text-primary-ink' : 'text-faint',
              )}
              style={{ left: `${(index / total) * 100}%`, width: `${(1 / total) * 100}%` }}
              title={formatMediumFr(day.date)}
            >
              {day.date.slice(8, 10)}
            </span>
          ))}
        </div>
      </div>

      <ul className="space-y-1">
        {rows.map((row) => {
          const startIdx = Math.max(0, positionOf(row.startDate));
          const endIdx = Math.min(total, positionOf(row.endDate) + 1);
          const status = STATUS_STYLE[row.status];
          const barColor = row.color ?? 'var(--color-faint, #9ca3af)';
          return (
            <li
              key={row.id}
              className="grid grid-cols-[minmax(9rem,14rem)_1fr] gap-3 items-center rounded-md hover:bg-sunken/40 px-1 py-1"
            >
              <span className="text-xs font-medium leading-snug" title={row.memberName}>
                {row.memberName}
              </span>
              <span className="relative h-6">
                {days.map((day, index) => (
                  <span
                    key={day.date}
                    aria-hidden
                    className={cn(
                      'absolute inset-y-0 border-l border-line/60',
                      day.weekday >= 6 && 'bg-sunken/50',
                      day.isToday && 'bg-primary-soft/50',
                    )}
                    style={{ left: `${(index / total) * 100}%`, width: `${(1 / total) * 100}%` }}
                  />
                ))}
                <span
                  className={cn(
                    'absolute top-1 bottom-1 rounded-control border',
                    status.fill === 'striped'
                      && 'repeating-linear-gradient-45',
                  )}
                  style={{
                    left: `${(startIdx / total) * 100}%`,
                    width: `${((endIdx - startIdx) / total) * 100}%`,
                    backgroundColor: status.fill === 'solid'
                      ? `color-mix(in srgb, ${barColor} 55%, var(--bg-raised))`
                      : status.fill === 'faint'
                        ? `color-mix(in srgb, ${barColor} 22%, var(--bg-raised))`
                        : undefined,
                    backgroundImage: status.fill === 'striped'
                      ? `repeating-linear-gradient(45deg, color-mix(in srgb, ${barColor} 55%, var(--bg-raised)) 0 6px, color-mix(in srgb, ${barColor} 20%, var(--bg-raised)) 6px 12px)`
                      : undefined,
                    borderColor: `color-mix(in srgb, ${barColor} 60%, var(--border))`,
                  }}
                  title={`${row.memberName} — ${row.label} · ${formatRangeFr(row.startDate, row.endDate)} · ${status.note}`}
                />
              </span>
            </li>
          );
        })}
      </ul>
      <p className="text-[0.65rem] text-muted pt-1">
        Fenêtre du {formatMediumFr(windowStart)} au {formatMediumFr(windowEnd)} · traits pleins =
        pré-validé, hachuré = en attente · les types masqués restent « Absent ».
      </p>
    </div>
  );
}
