'use client';

import { useMemo, useState } from 'react';
import { ChevronLeft, ChevronRight, Moon } from 'lucide-react';
import { Button } from '@/components/ui';
import { addDays, diffDays, formatMediumFr, formatRangeFr } from '@/lib/dates';
import { teamShiftMinutes } from '@/lib/team-planning-shared';
import type { getTeamPlanningWorkspace } from '@/server/services/team-planning';

type Shift = Awaited<ReturnType<typeof getTeamPlanningWorkspace>>['published'][number];
const clock = (minutes: number) => `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
const normalize = (name: string) => name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLocaleLowerCase('fr-FR');
function workload(shifts: Shift[]) {
  try {
    const minutes = shifts.reduce((sum, shift) => sum + teamShiftMinutes(shift), 0);
    if (!Number.isFinite(minutes) || minutes < 0) return 'À vérifier';
    return `${Math.floor(minutes / 60)} h ${String(Math.floor(minutes % 60)).padStart(2, '0')}`;
  } catch { return 'À vérifier'; }
}

/** Projection des seuls créneaux déjà autorisés par le service. Une case vide
 * n’est ni une absence ni un repos certifié : aucune source n’est inventée. */
export function PublishedRotation({ shifts, start, end }: { shifts: Shift[]; start: string; end: string }) {
  const [offset, setOffset] = useState(0);
  const [search, setSearch] = useState('');
  const lastOffset = Math.floor(diffDays(start, end) / 7) * 7;
  const activeOffset = Math.min(offset, lastOffset);
  const first = addDays(start, activeOffset);
  const last = addDays(first, Math.min(6, diffDays(first, end)));
  const dates = Array.from({ length: diffDays(first, last) + 1 }, (_, index) => addDays(first, index));
  const people = useMemo(() => {
    const rows = new Map<string, { id: string; name: string; shifts: Shift[] }>();
    for (const shift of shifts) {
      if (!rows.has(shift.userId)) rows.set(shift.userId, { id: shift.userId, name: shift.userName, shifts: [] });
      rows.get(shift.userId)!.shifts.push(shift);
    }
    return [...rows.values()].sort((a, b) => a.name.localeCompare(b.name, 'fr'));
  }, [shifts]);
  const matching = people.filter((person) => normalize(person.name).includes(normalize(search.trim())));
  return <section aria-label="Rotation publiée par personne" className="space-y-4">
    <div className="flex flex-wrap items-end justify-between gap-3">
      <label className="grid min-w-0 flex-1 gap-1 text-sm sm:max-w-sm">Rechercher dans la rotation<input type="search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Nom ou prénom" className="h-10 w-full rounded-control border border-line bg-raised px-3" /></label>
      <div className="flex items-center gap-2"><Button variant="secondary" size="sm" disabled={activeOffset === 0} onClick={() => setOffset(Math.max(0, activeOffset - 7))} aria-label="Sept jours précédents"><ChevronLeft className="h-4 w-4" aria-hidden /></Button><p role="status" className="text-sm font-medium">{formatRangeFr(first, last)}</p><Button variant="secondary" size="sm" disabled={activeOffset >= lastOffset} onClick={() => setOffset(Math.min(lastOffset, activeOffset + 7))} aria-label="Sept jours suivants"><ChevronRight className="h-4 w-4" aria-hidden /></Button></div>
    </div>
    <p className="text-xs text-muted">{matching.length} personne{matching.length > 1 ? 's' : ''} ayant des créneaux sur la période choisie. Les nuits sont affichées au jour de leur début ; « Aucun créneau » ne signifie pas une absence. Les totaux déduisent les pauses prévues.</p>
    <div className="max-w-full overflow-x-auto rounded-control border border-line" tabIndex={0} role="region" aria-label="Tableau des horaires publiés, défilement horizontal">
      <table className="w-full border-collapse text-left text-sm"><caption className="sr-only">Horaires publiés par personne du {first} au {last}</caption>
        <thead className="bg-sunken"><tr><th scope="col" className="sticky left-0 z-10 min-w-36 border-b border-line bg-sunken p-3">Personne</th>{dates.map((date) => <th scope="col" key={date} className="min-w-32 border-b border-l border-line p-3 font-medium"><time dateTime={date}>{formatMediumFr(date)}</time></th>)}</tr></thead>
        <tbody>{matching.map((person) => <tr key={person.id}><th scope="row" className="sticky left-0 z-10 max-w-48 border-b border-line bg-raised p-3 align-top"><p className="break-words font-semibold">{person.name}</p><p className="mt-1 text-xs font-normal text-muted">{workload(person.shifts.filter((shift) => shift.date >= first && shift.date <= last))} sur ces jours</p></th>{dates.map((date) => {
          const day = person.shifts.filter((shift) => shift.date === date);
          return <td key={date} className="border-b border-l border-line p-2 align-top">{day.length ? <ul className="space-y-2">{day.map((shift) => <li key={shift.id} className={`space-y-1 rounded-control p-2 ${shift.endDayOffset ? 'bg-info-soft' : 'bg-sunken'}`}>
            <p className="flex items-center gap-1.5 font-medium">{shift.endDayOffset > 0 && <Moon className="h-3.5 w-3.5 shrink-0" aria-hidden />}{shift.slotLabel}</p>
            <p className="whitespace-nowrap tabular-nums">{clock(shift.startMinute)}–{clock(shift.endMinute)}</p>{shift.endDayOffset > 0 && <p className="text-xs text-info">Fin le lendemain</p>}
            <p className="text-xs text-muted">{shift.positionLabel}</p><p className="text-xs text-muted">{shift.timeZone}{shift.breakMinutes > 0 ? ` · pause ${shift.breakMinutes} min` : ''}</p>
          </li>)}</ul> : <span className="block p-2 text-xs text-muted">Aucun créneau</span>}</td>;
        })}</tr>)}</tbody>
      </table>
      {!matching.length && <p className="p-4 text-sm text-muted">Aucune personne ne correspond à cette recherche.</p>}
    </div>
  </section>;
}
