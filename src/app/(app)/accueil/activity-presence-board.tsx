import Link from 'next/link';
import { ArrowRight, CircleAlert, UsersRound } from 'lucide-react';
import { Avatar, Card, cn } from '@/components/ui';
import type {
  ActivityPresenceGroup,
  ActivityPresenceMember,
  ActivityPresenceState,
} from '@/server/services/activity-presence';

function isPresent(state: ActivityPresenceState): boolean {
  return state === 'present' || state === 'tentative';
}

function PresencePerson({
  member,
  state,
}: {
  member: ActivityPresenceMember;
  state: ActivityPresenceState;
}) {
  const tentative = state === 'tentative';
  return (
    <li
      className={cn(
        'flex min-w-0 items-center gap-2 rounded-md px-2 py-1.5',
        tentative ? 'bg-warning-soft/55' : 'bg-raised/72',
      )}
      title={tentative ? `${member.name} · demande en attente, présence maintenue` : member.name}
    >
      <span className="relative shrink-0">
        <Avatar
          name={member.name}
          emoji={member.avatarEmoji}
          color={member.avatarColor ?? undefined}
          imageUrl={member.imageUrl}
          zoom={member.avatarZoom}
          offsetX={member.avatarOffsetX}
          offsetY={member.avatarOffsetY}
          size="xs"
        />
        {tentative && (
          <span
            className="absolute -right-0.5 -top-0.5 h-2 w-2 rounded-full border border-raised bg-warning"
            aria-hidden
          />
        )}
      </span>
      <span className="text-xs font-medium leading-snug">{member.name}</span>
    </li>
  );
}

function HalfDay({
  label,
  half,
  members,
  group,
}: {
  label: string;
  half: 'morning' | 'afternoon';
  members: ActivityPresenceMember[];
  group: ActivityPresenceGroup;
}) {
  const scheduled = members.filter((member) => member[half] !== 'not_scheduled');
  const present = scheduled.filter((member) => isPresent(member[half]));
  const away = scheduled.filter((member) => member[half] === 'away');
  const projectedPresent = present.filter((member) => member[half] === 'present').length;
  const required = group.coverageThresholdType === 'PERCENT'
    ? Math.ceil(scheduled.length * group.minimumAvailablePercent / 100)
    : group.minimumAvailable;
  const ruleEnabled = group.coverageMode !== 'OFF' && required > 0;
  const belowThreshold = ruleEnabled && scheduled.length > 0 && projectedPresent < required;

  return (
    <section className="min-w-0 rounded-control border border-line bg-sunken/25 p-2.5">
      <div className="mb-2 flex items-center justify-between gap-2">
        <h4 className="text-[0.68rem] font-semibold uppercase tracking-wide text-muted">
          {label}
        </h4>
        <span
          className={cn(
            'rounded-full px-2 py-0.5 text-[0.65rem] font-semibold tabular',
            belowThreshold || away.length > 0
              ? 'bg-warning-soft text-warning'
              : 'bg-success-soft text-success',
          )}
        >
          {present.length}/{scheduled.length}
        </span>
      </div>

      {present.length > 0 ? (
        <ul className="grid grid-cols-2 gap-1 xl:grid-cols-1 2xl:grid-cols-2">
          {present.map((member) => (
            <PresencePerson key={member.id} member={member} state={member[half]} />
          ))}
        </ul>
      ) : (
        <p className="rounded-md bg-raised/60 px-2 py-2 text-xs text-muted">
          {scheduled.length === 0 ? 'Repos planifié' : 'Personne présente'}
        </p>
      )}

      {away.length > 0 && (
        <div className="mt-2 border-t border-line pt-2">
          <p className="mb-1 text-[0.62rem] font-semibold uppercase tracking-wide text-faint">
            Absent{away.length > 1 ? 's' : ''}
          </p>
          <p className="text-xs leading-relaxed text-muted">
            {away.map((member) => member.name).join(', ')}
          </p>
        </div>
      )}
      {belowThreshold && (
        <p className="mt-2 flex items-start gap-1.5 rounded-md bg-warning-soft px-2 py-1.5 text-[0.65rem] font-medium leading-snug text-warning">
          <CircleAlert className="mt-0.5 h-3 w-3 shrink-0" aria-hidden />
          Sous le seuil projeté : {required} personne{required > 1 ? 's' : ''} attendue{required > 1 ? 's' : ''}.
        </p>
      )}
    </section>
  );
}

export function ActivityPresenceBoard({
  groups,
  date,
}: {
  groups: ActivityPresenceGroup[];
  date: string;
}) {
  const populated = groups.filter((group) => group.members.length > 0);

  return (
    <Card className="overflow-hidden p-5 lg:p-6 xl:col-span-12">
      <div className="mb-5 flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <UsersRound className="h-4 w-4 text-primary-ink" aria-hidden />
            <h2 className="text-sm font-semibold">L’équipe aujourd’hui, par activité</h2>
          </div>
          <p className="mt-1 text-xs text-muted">
            Présences et absences, du matin à l’après-midi. Les motifs restent privés.
          </p>
        </div>
        <Link
          href={`/calendrier?mois=${date.slice(0, 7)}&affichage=compact&periode=semaine&jour=${date}`}
          className="inline-flex items-center gap-1 text-xs font-medium text-primary-ink hover:underline"
        >
          Ouvrir le calendrier <ArrowRight className="h-3.5 w-3.5" aria-hidden />
        </Link>
      </div>

      {populated.length > 0 ? (
        <div className="grid gap-4 lg:grid-cols-2 xl:grid-cols-3">
          {populated.map((group) => (
            <article
              key={group.id}
              className="overflow-hidden rounded-card border border-line bg-raised shadow-card"
            >
              <header className="flex items-center gap-2.5 border-b border-line px-4 py-3">
                <span
                  className="h-3 w-3 shrink-0 rounded-full"
                  style={{ backgroundColor: group.color }}
                  aria-hidden
                />
                <h3
                  className="line-clamp-2 min-w-0 flex-1 text-sm font-semibold leading-tight"
                  title={group.name}
                >
                  {group.name}
                </h3>
                {group.coverageMode !== 'OFF'
                  && (
                    group.coverageThresholdType === 'PERCENT'
                      ? group.minimumAvailablePercent > 0
                      : group.minimumAvailable > 0
                  ) && (
                  <span className="rounded-full bg-primary-soft px-2 py-0.5 text-[0.62rem] font-semibold text-primary-ink">
                    seuil {group.coverageThresholdType === 'PERCENT'
                      ? `${group.minimumAvailablePercent} %`
                      : group.minimumAvailable}
                  </span>
                )}
                <span className="text-xs tabular text-muted">{group.members.length}</span>
              </header>
              <div className="grid grid-cols-2 gap-2 p-2.5">
                <HalfDay label="Matin" half="morning" members={group.members} group={group} />
                <HalfDay label="Après-midi" half="afternoon" members={group.members} group={group} />
              </div>
            </article>
          ))}
        </div>
      ) : (
        <div className="flex items-center gap-3 rounded-control bg-sunken/40 p-4">
          <CircleAlert className="h-5 w-5 shrink-0 text-warning" aria-hidden />
          <p className="text-sm text-muted">
            Les activités n’ont pas encore de membres affectés.
          </p>
        </div>
      )}
    </Card>
  );
}
