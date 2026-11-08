// Couverture par équipe aujourd'hui : barres empilées matin / après-midi et
// seuil minimum marqué — le risque projeté ressort immédiatement.

import { CircleAlert } from 'lucide-react';
import { cn } from '@/components/ui';
import type { PilotageCoverageHalf } from '@/server/domain/pilotage-presence';

export type CoverageHalfPoint = PilotageCoverageHalf;

export interface CoverageTeamCard {
  id: string;
  name: string;
  color: string;
  coverageMode: 'OFF' | 'WARN' | 'BLOCK';
  morning: CoverageHalfPoint;
  afternoon: CoverageHalfPoint;
}

function HalfLine({ label, half }: { label: string; half: CoverageHalfPoint }) {
  const total = Math.max(half.scheduled, half.required, 1);
  const pct = (value: number) => `${(value / total) * 100}%`;
  return (
    <div className="flex items-center gap-3">
      <span className="w-16 shrink-0 text-[0.65rem] font-semibold uppercase tracking-wide text-faint">
        {label}
      </span>
      <div className="relative flex-1 h-5 rounded-control bg-sunken overflow-hidden">
        <span className="absolute inset-y-0 left-0 bg-success/60" style={{ width: pct(half.available) }} aria-hidden />
        <span
          className="absolute inset-y-0 bg-warning/60"
          style={{ left: pct(half.available), width: pct(half.tentative) }}
          aria-hidden
        />
        <span
          className="absolute inset-y-0 bg-coral/50"
          style={{ left: pct(half.available + half.tentative), width: pct(half.away) }}
          aria-hidden
        />
        {half.required > 0 && (
          <span
            className="absolute inset-y-0 w-0.5 bg-fg"
            style={{ left: pct(half.required) }}
            aria-hidden
            title={`Seuil minimum : ${half.required}`}
          />
        )}
      </div>
      <span
        title={`${half.available} disponibles si les demandes en attente sont pré-validées, sur ${half.scheduled} personnes planifiées`}
        className={cn(
          'shrink-0 text-xs tabular font-semibold',
          half.below ? 'text-coral' : 'text-muted',
        )}
      >
        {half.available}/{half.scheduled}
      </span>
    </div>
  );
}

export function TeamCoveragePanel({ teams }: { teams: CoverageTeamCard[] }) {
  if (teams.length === 0) return null;
  return (
    <div className="grid gap-3 lg:grid-cols-2">
      {teams.map((team) => {
        const atRisk = team.morning.below || team.afternoon.below;
        return (
          <article
            key={team.id}
            className="rounded-card border border-line bg-raised p-3.5"
          >
            <div className="mb-2.5 flex items-center gap-2">
              <span
                className="h-3 w-3 shrink-0 rounded-full"
                style={{ backgroundColor: team.color }}
                aria-hidden
              />
              <h3 className="text-sm font-semibold leading-snug flex-1">{team.name}</h3>
              {atRisk && (
                <span className="inline-flex items-center gap-1 rounded-full bg-warning-soft px-2 py-0.5 text-[0.62rem] font-semibold text-warning">
                  <CircleAlert className="h-3 w-3" aria-hidden />
                  {team.morning.confirmedBelow || team.afternoon.confirmedBelow ? 'Sous le seuil' : 'Risque si pré-validé'}
                </span>
              )}
            </div>
            <div className="space-y-2">
              <HalfLine label="Matin" half={team.morning} />
              <HalfLine label="Après-midi" half={team.afternoon} />
            </div>
            {team.morning.required > 0 || team.afternoon.required > 0 ? (
              <p className="mt-2 text-[0.65rem] text-muted">
                Disponibles après pré-validation des demandes en attente. Le trait marque le seuil attendu.
              </p>
            ) : (
              <p className="mt-2 text-[0.65rem] text-muted">Aucun seuil de continuité configuré.</p>
            )}
          </article>
        );
      })}
    </div>
  );
}
