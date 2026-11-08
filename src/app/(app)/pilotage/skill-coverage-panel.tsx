import Link from 'next/link';
import { ArrowRight } from 'lucide-react';
import { Card, Pill } from '@/components/ui';
import { formatMediumFr, formatRangeFr } from '@/lib/dates';
import type { PilotageSkillWindow } from '@/server/domain/pilotage-skills';

export function SkillCoveragePanel({ window, teams, start, end, canViewCalendar }: {
  window: PilotageSkillWindow;
  teams: readonly { id: string; name: string }[];
  start: string;
  end: string;
  canViewCalendar: boolean;
}) {
  const teamById = new Map(teams.map((team) => [team.id, team]));
  const renderSlot = (slot: PilotageSkillWindow['slots'][number]) => (
    <li key={`${slot.skillId}:${slot.date}:${slot.half}`} className="min-w-0 rounded-control border border-line bg-raised p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="break-words text-sm font-semibold">{slot.skillName}</p>
          <p className="mt-1 text-xs text-muted first-letter:uppercase">
            {formatMediumFr(slot.date)} · {slot.half === 'MORNING' ? 'matin' : 'après-midi'}
          </p>
        </div>
        <Pill tone={slot.confirmedBelow ? 'danger' : 'warning'}>
          {slot.confirmedBelow ? 'Déficit confirmé' : 'Sous réserve des demandes'}
        </Pill>
      </div>
      <p className="mt-3 text-sm">
        <strong className="tabular">{slot.available} disponible{slot.available > 1 ? 's' : ''}</strong>
        {slot.tentative > 0 ? ' si toutes les demandes en attente sont pré-validées' : ' sur vos équipes'}
        {' '}· minimum : {slot.required}
      </p>
      {canViewCalendar && <div className="mt-3 flex flex-wrap gap-x-4 gap-y-1">
        {slot.teamIds.flatMap((teamId) => {
          const team = teamById.get(teamId);
          if (!team) return [];
          const params = new URLSearchParams({ mois: slot.date.slice(0, 7), affichage: 'planning', periode: 'semaine', ancre: slot.date, equipe: teamId });
          return [<Link key={teamId} href={`/calendrier?${params.toString()}`}
            className="inline-flex min-h-9 items-center gap-1.5 text-xs font-medium text-primary-ink hover:underline"
            aria-label={`Voir ${team.name} le ${formatMediumFr(slot.date)} ${slot.half === 'MORNING' ? 'matin' : 'après-midi'}`}>
            Calendrier · {team.name} <ArrowRight className="h-3.5 w-3.5 shrink-0" aria-hidden />
          </Link>];
        })}
      </div>}
    </li>
  );
  return (
    <Card id="competences" aria-label="Compétences à sécuriser" className="scroll-mt-36 p-5 lg:p-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">Compétences à sécuriser · 14 jours</h2>
        {window.slots.length > 0 && <Pill tone="warning">{window.slots.length} vigilance{window.slots.length > 1 ? 's' : ''}</Pill>}
      </div>
      <p className="mt-1 text-xs text-muted first-letter:uppercase">{formatRangeFr(start, end)}</p>
      <p className="mt-3 text-sm text-muted">
        Sur vos équipes, une compétence peut manquer même quand l’effectif est suffisant.
      </p>
      <p className="mt-1 text-xs text-muted">Les relais hors de votre périmètre ne sont pas comptés.</p>
      {window.slots.length === 0 ? <p className="mt-4 rounded-control bg-sunken p-4 text-sm text-muted">
        {window.evaluatedSkills === 0
          ? 'Aucune compétence critique configurée dans ce périmètre. La couverture des compétences n’est pas évaluée.'
          : window.evaluatedHalves === 0
            ? 'Aucun créneau de travail à évaluer pour ces compétences sur la période.'
            : 'Aucun déficit détecté pour les compétences évaluées dans ce périmètre, même si les demandes en attente sont pré-validées.'}
      </p> : <>
        <ul className="mt-4 grid gap-3 md:grid-cols-2">{window.slots.slice(0, 8).map(renderSlot)}</ul>
        {window.slots.length > 8 && <details className="mt-4">
          <summary className="cursor-pointer py-2 text-sm font-medium text-primary-ink">
            {window.slots.length === 9 ? 'Afficher la dernière vigilance' : `Afficher les ${window.slots.length - 8} autres vigilances`}
          </summary>
          <ul className="mt-3 grid gap-3 md:grid-cols-2">{window.slots.slice(8).map(renderSlot)}</ul>
        </details>}
      </>}
    </Card>
  );
}
