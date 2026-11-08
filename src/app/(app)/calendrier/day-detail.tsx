// Détail d'une journée, commun à toutes les formes : anniversaires, moments
// d'équipe, férié, vacances scolaires et présence par demi-journée.

import Link from 'next/link';
import { Avatar, Card, cn } from '@/components/ui';
import { TemporaryContractMarker } from '@/components/temporary-contract-marker';
import { teamEventPartLabel } from '@/lib/team-event-presentation';
import type { CalendarPresenceState } from '@/server/domain/presence';
import { DAY_FULL_FMT, halfStateLabel, utcDate } from './calendar-ui';
import type { CalendarData } from './calendar-data';

function stateClass(state: CalendarPresenceState): string {
  if (state === 'away') return 'border-coral/25 bg-coral-soft text-coral';
  if (state === 'tentative') return 'border-warning/25 bg-warning-soft text-warning';
  if (state === 'present') return 'border-success/25 bg-success-soft text-success';
  return 'border-line bg-sunken text-muted';
}

export function CalendarDayDetail({
  data,
  date,
  closeHref,
  recordHref,
}: {
  data: CalendarData;
  date: string;
  closeHref: string;
  recordHref: (memberId: string) => string;
}) {
  const holiday = data.holidayByDate.get(date);
  const school = data.schoolHolidayByDate.get(date);
  const birthdays = data.birthdaysByDate.get(date) ?? [];
  const events = data.teamEventsByDate.get(date) ?? [];

  return (
    <Card className="space-y-4 border-primary/40 p-4 sm:p-5" id="detail-jour">
      <div className="flex items-start justify-between gap-3">
        <div>
          <p className="text-xs font-semibold uppercase tracking-wide text-primary-ink">Détail de la journée</p>
          <h2 className="text-xl font-semibold first-letter:uppercase">
            {DAY_FULL_FMT.format(utcDate(date))}
          </h2>
        </div>
        <Link href={closeHref} className="text-sm text-muted hover:text-fg">Fermer</Link>
      </div>

      {birthdays.length > 0 && (
        <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
          {birthdays.map((birthday) => (
            <div key={birthday.userId} className="flex items-center gap-3 rounded-control border border-solar/30 bg-solar-soft/45 p-3">
              <Avatar
                name={birthday.userName}
                emoji={birthday.emoji}
                color={birthday.avatarColor}
                imageUrl={birthday.imageUrl}
                zoom={birthday.avatarZoom}
                offsetX={birthday.avatarOffsetX}
                offsetY={birthday.avatarOffsetY}
                size="sm"
              />
              <div className="min-w-0">
                <p className="truncate font-semibold">🎂 Anniversaire de {birthday.firstName}</p>
                <p className="text-sm text-muted">Toute la journée · sans impact sur la présence</p>
              </div>
            </div>
          ))}
        </div>
      )}

      {events.length > 0 && (
        <section aria-labelledby="daily-team-events-title" className="space-y-2">
          <h3 id="daily-team-events-title" className="text-sm font-semibold">Moments d’équipe</h3>
          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {events.map((event) => (
              <article
                key={event.key}
                className="rounded-control border p-3"
                style={{
                  borderColor: `color-mix(in srgb, ${event.typeColor} 32%, var(--border))`,
                  backgroundColor: `color-mix(in srgb, ${event.typeColor} 10%, var(--bg-raised))`,
                }}
              >
                <div className="flex items-start gap-2.5">
                  <span
                    className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-control text-xl"
                    style={{ backgroundColor: `color-mix(in srgb, ${event.typeColor} 20%, var(--bg-sunken))` }}
                    aria-hidden
                  >
                    {event.typeEmoji}
                  </span>
                  <div className="min-w-0">
                    <p className="font-semibold">{event.title}</p>
                    <p className="mt-0.5 text-xs text-muted">
                      {event.typeLabel} · {event.teamName} · {teamEventPartLabel(event, date)}
                    </p>
                  </div>
                </div>
                {event.description && <p className="mt-2 text-sm leading-relaxed text-muted">{event.description}</p>}
                {event.reminderLabel && <p className="mt-2 text-xs font-medium text-primary-ink">Rappel : {event.reminderLabel}</p>}
              </article>
            ))}
          </div>
        </section>
      )}

      {holiday && (
        <p className="rounded-control border border-solar/25 bg-solar-soft px-3 py-2 text-sm font-medium text-solar">
          Jour férié · {holiday.label}.
          {holiday.appliesToAll
            ? ' Aucun créneau de présence n’est planifié.'
            : ` Concerne ${holiday.userIds.length} personne${holiday.userIds.length > 1 ? 's' : ''} sur ${holiday.totalMembers}.`}
        </p>
      )}
      {school && (
        <p className="rounded-control border border-info/25 bg-info-soft px-3 py-2 text-sm font-medium text-info">
          Vacances scolaires · {school}. Jours travaillés et décomptés normalement — repère pour les congés familiaux.
        </p>
      )}

      <section aria-labelledby="daily-presence-title" className="space-y-3">
        <div>
          <h3 id="daily-presence-title" className="text-sm font-semibold">Présence par demi-journée</h3>
          <p className="mt-0.5 text-xs text-muted">
            Les horaires individuels, fériés et périodes de rattachement sont pris en compte.
          </p>
        </div>
        {data.memberRows.length === 0 ? (
          <p className="text-sm text-muted">Aucune personne ne correspond aux filtres.</p>
        ) : (
          <div className="grid gap-2 md:grid-cols-2 xl:grid-cols-3">
            {data.memberRows.map((row) => {
              const halves = (['MORNING', 'AFTERNOON'] as const).map((half) => {
                const cell = data.cell(row, date, half);
                return { half, state: cell.state, label: halfStateLabel(cell) };
              });
              return (
                <div key={row.key} className="rounded-control border border-line p-3">
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <Avatar
                      name={row.member.name}
                      emoji={row.member.avatarEmoji}
                      color={row.member.avatarColor ?? undefined}
                      imageUrl={row.member.imageUrl}
                      zoom={row.member.avatarZoom}
                      offsetX={row.member.avatarOffsetX}
                      offsetY={row.member.avatarOffsetY}
                      size="xs"
                    />
                    <p className={cn('flex min-w-0 items-center text-sm font-semibold', data.todayTone(row))}>
                      <span className="truncate">{row.member.name}</span>
                      <TemporaryContractMarker temporary={row.member.temporaryContract} />
                    </p>
                    {data.recordable.has(row.member.id) && (
                      <Link href={recordHref(row.member.id)} className="inline-flex min-h-6 items-center text-xs text-primary-ink underline">
                        Enregistrer un congé pour {row.member.name}
                      </Link>
                    )}
                  </div>
                  <div className="mt-3 grid grid-cols-2 gap-2">
                    {halves.map(({ half, state, label }) => (
                      <div key={half} className={cn('min-w-0 rounded-md border px-2 py-1.5', stateClass(state))} title={label}>
                        <p className="text-[0.62rem] font-semibold uppercase tracking-wide opacity-80">
                          {half === 'MORNING' ? 'Matin' : 'Après-midi'}
                        </p>
                        <p className="mt-0.5 truncate text-xs font-semibold">{label}</p>
                      </div>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>
    </Card>
  );
}
