import Link from 'next/link';
import { ArrowRight, CircleAlert } from 'lucide-react';
import { Card, Pill } from '@/components/ui';
import { formatMediumFr, formatRangeFr } from '@/lib/dates';
import type { PilotageRiskSlot, PilotageTeam } from '@/server/domain/pilotage-presence';

export function UpcomingCoveragePanel({
  teams,
  slots,
  start,
  end,
  canViewCalendar,
}: {
  teams: readonly PilotageTeam[];
  slots: readonly PilotageRiskSlot[];
  start: string;
  end: string;
  canViewCalendar: boolean;
}) {
  const teamById = new Map(teams.map((team) => [team.id, team]));
  const configured = teams.some((team) => team.coverageMode !== 'OFF' && (
    team.coverageThresholdType === 'PERCENT'
      ? team.minimumAvailablePercent > 0
      : team.minimumAvailable > 0
  ));
  const renderSlot = (slot: PilotageRiskSlot) => {
    const team = teamById.get(slot.teamId);
    if (!team) return null;
    const calendarParams = new URLSearchParams({
      mois: slot.date.slice(0, 7),
      affichage: 'planning',
      periode: 'semaine',
      ancre: slot.date,
      equipe: slot.teamId,
    });
    return (
      <li key={`${slot.teamId}:${slot.date}:${slot.half}`} className="rounded-control border border-line bg-raised p-4">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <p className="font-semibold text-sm">{team.name}</p>
            <p className="mt-1 text-xs text-muted first-letter:uppercase">
              {formatMediumFr(slot.date)} · {slot.half === 'MORNING' ? 'matin' : 'après-midi'}
            </p>
          </div>
          <Pill tone={slot.confirmedBelow ? 'danger' : 'warning'}>
            {slot.confirmedBelow ? 'Déficit confirmé' : 'Risque si pré-validé'}
          </Pill>
        </div>
        <p className="mt-3 text-sm">
          <strong className="tabular">{slot.available} disponible{slot.available > 1 ? 's' : ''}</strong>
          {' '}sur {slot.scheduled} · minimum {slot.required}
        </p>
        {slot.tentative > 0 && (
          <p className="mt-1 text-xs text-muted">
            Après pré-validation de {slot.tentative} demande{slot.tentative > 1 ? 's' : ''} en attente.
          </p>
        )}
        {canViewCalendar && (
          <Link
            href={`/calendrier?${calendarParams.toString()}`}
            className="mt-3 inline-flex min-h-9 items-center gap-1.5 text-xs font-medium text-primary-ink hover:underline"
            aria-label={`Voir ${team.name} dans le calendrier le ${formatMediumFr(slot.date)} ${slot.half === 'MORNING' ? 'matin' : 'après-midi'}`}
          >
            Voir ce créneau <ArrowRight className="h-3.5 w-3.5" aria-hidden />
          </Link>
        )}
      </li>
    );
  };

  return (
    <Card className="p-5 lg:p-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">Demi-journées sous tension · 14 jours</h2>
        {slots.length > 0 && <Pill tone="warning">{slots.length} créneau{slots.length > 1 ? 'x' : ''}</Pill>}
      </div>
      <p className="mt-1 text-xs text-muted first-letter:uppercase">{formatRangeFr(start, end)}</p>
      <p className="mt-3 text-sm text-muted">
        Seuils d’effectif par équipe, rythmes de travail, fériés et rattachements datés inclus.
        {' '}Les demandes en attente comptent une seule fois dans le scénario après pré-validation.
      </p>
      {slots.length === 0 ? (
        <p className="mt-4 rounded-control bg-sunken p-4 text-sm text-muted">
          {configured
            ? 'Aucun créneau planifié sous les seuils configurés sur cette période, même si les demandes en attente sont pré-validées.'
            : 'Aucun seuil d’effectif actif dans votre périmètre. Les alertes apparaîtront après configuration des règles de continuité.'}
        </p>
      ) : (
        <>
          <p className="mt-3 flex items-start gap-2 text-xs text-muted">
            <CircleAlert className="h-4 w-4 shrink-0 text-warning" aria-hidden />
            Un déficit confirmé existe déjà avec les absences approuvées. Un risque dépend encore des demandes en attente.
          </p>
          <ul className="mt-4 grid gap-3 md:grid-cols-2">{slots.slice(0, 8).map(renderSlot)}</ul>
          {slots.length > 8 && (
            <details className="mt-4">
              <summary className="cursor-pointer py-2 text-sm font-medium text-primary-ink">
                Afficher les {slots.length - 8} autres créneaux
              </summary>
              <ul className="mt-3 grid gap-3 md:grid-cols-2">{slots.slice(8).map(renderSlot)}</ul>
            </details>
          )}
        </>
      )}
    </Card>
  );
}
