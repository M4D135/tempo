'use client';

import { useMemo, useState, useTransition } from 'react';
import { ChevronLeft, ChevronRight, GripVertical, Moon, Pencil, Plus, Search, X } from 'lucide-react';
import { Alert, Button, Modal, Pill } from '@/components/ui';
import { addDays, diffDays, formatMediumFr, formatRangeFr, isValidISODate } from '@/lib/dates';
import { formatTimeOfDay, parseTimeOfDay } from '@/lib/time-of-day';
import type { PlanningIssue } from '@/server/domain/team-planning';
import { planningSettingsAt, teamShiftMinutes } from '@/lib/team-planning-shared';
import type { getTeamPlanningWorkspace, getTeamPlanningDraftReplacementSuggestions, updateTeamPlanningDraftShift } from '@/server/services/team-planning';
import { suggestPlanningDraftReplacementsAction } from './actions';

import { useUnsavedChanges } from '@/lib/use-unsaved-changes';
import { PlannedBreaksEditor, type PlannedBreak } from './planned-breaks-editor';

type Workspace = Awaited<ReturnType<typeof getTeamPlanningWorkspace>>;
type Draft = Workspace['drafts'][number];
type Shift = Draft['shifts'][number];
type Edit = Parameters<typeof updateTeamPlanningDraftShift>[3];
type Suggestions = Awaited<ReturnType<typeof getTeamPlanningDraftReplacementSuggestions>>;
const field = 'h-11 w-full min-w-0 rounded-control border border-line bg-raised px-3 text-sm';
const normalize = (value: string) => value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLocaleLowerCase('fr-FR');
const timing = (shift: Shift) => ({ startMinute: shift.startMinute, endMinute: shift.endMinute, endDayOffset: shift.endDayOffset as 0 | 1, breakMinutes: shift.breakMinutes, ...(shift.plannedBreaks?.length ? { plannedBreaks: shift.plannedBreaks } : {}) });
export function draftMoveInput(shift: Shift, userId: string, date: string): Edit {
  return { shiftId: shift.id, userId, date, slotCode: shift.slotCode, positionCode: shift.positionCode, timing: timing(shift) };
}
export function draftBoardPeople(members: Workspace['members'], shifts: Shift[]) {
  const people = new Map(members.map((member) => [member.id, { ...member, byDate: new Map<string, Shift[]>() }]));
  for (const shift of shifts) {
    if (!people.has(shift.userId)) people.set(shift.userId, { id: shift.userId, name: shift.userName, byDate: new Map() });
    const dates = people.get(shift.userId)!.byDate;
    dates.set(shift.date, [...dates.get(shift.date) ?? [], shift]);
  }
  return [...people.values()].sort((a, b) => a.name.localeCompare(b.name, 'fr'));
}
function duration(shifts: Shift[]) {
  try { const minutes = shifts.reduce((sum, shift) => sum + teamShiftMinutes(shift), 0); return `${Math.floor(minutes / 60)} h ${String(Math.floor(minutes % 60)).padStart(2, '0')}`; }
  catch { return 'Durée à vérifier'; }
}

function ServiceEditor({ draft, members, initial, pending, error, onChange, close }: {
  draft: Draft; members: Workspace['members']; initial: { shift?: Shift; userId: string; date: string }; pending: boolean; error: string | null;
  onChange: (input: Edit) => void; close: () => void;
}) {
  const shift = initial.shift;
  const settingsAtStart = planningSettingsAt(draft.revisions, initial.date);
  const slot = settingsAtStart.slots.find((item) => item.code === shift?.slotCode) ?? settingsAtStart.slots[0];
  const [form, setForm] = useState({ userId: initial.userId, date: initial.date, slotCode: shift?.slotCode ?? slot.code,
    positionCode: shift?.positionCode ?? settingsAtStart.positions[0].code, start: formatTimeOfDay(shift?.startMinute ?? slot.startMinute),
    end: formatTimeOfDay(shift?.endMinute ?? slot.endMinute), endDayOffset: shift?.endDayOffset ?? slot.endDayOffset, pause: String(shift?.breakMinutes ?? slot.breakMinutes), plannedBreaks: (shift?.plannedBreaks ?? slot.plannedBreaks ?? []) as PlannedBreak[] });
  const [suggestions, setSuggestions] = useState<Suggestions | null>(null);
  const [suggestionError, setSuggestionError] = useState<string | null>(null);
  const [checking, check] = useTransition();
  const validDate = isValidISODate(form.date) && form.date >= draft.startDate && form.date <= draft.endDate;
  const settings = validDate ? planningSettingsAt(draft.revisions, form.date) : settingsAtStart;
  const validCodes = settings.slots.some((item) => item.code === form.slotCode) && settings.positions.some((item) => item.code === form.positionCode);
  const savedSelection = !!shift && form.date === shift.date && form.userId === shift.userId && form.slotCode === shift.slotCode && form.positionCode === shift.positionCode && form.start === formatTimeOfDay(shift.startMinute) && form.end === formatTimeOfDay(shift.endMinute) && form.endDayOffset === shift.endDayOffset && form.pause === String(shift.breakMinutes) && JSON.stringify(form.plannedBreaks) === JSON.stringify(shift.plannedBreaks ?? []);
  const [initialForm] = useState(form);
  const editorDirty = JSON.stringify(form) !== JSON.stringify(initialForm);
  const { confirmDiscardChanges } = useUnsavedChanges(editorDirty);
  const closeEditor = () => { if (!editorDirty || confirmDiscardChanges()) close(); };
  const choices = members.some((member) => member.id === form.userId) ? members : [{ id: form.userId, name: shift?.userName ?? 'Ancien membre' }, ...members];
  return <Modal open onClose={() => { if (!pending && !checking) closeEditor(); }} label={shift ? 'Modifier un service du brouillon' : 'Ajouter un service au brouillon'}>
    <div className="mb-4 flex items-start justify-between gap-3"><div><p className="mb-1 text-xs font-medium text-warning">Brouillon · non publié</p><h3 className="text-lg font-semibold">{shift ? 'Modifier ce service' : 'Ajouter un service'}</h3></div><Button variant="ghost" size="sm" aria-label="Fermer l’éditeur de service" disabled={pending || checking} onClick={closeEditor}><X className="h-4 w-4" aria-hidden /></Button></div>
    {error && <Alert level="danger">{error}</Alert>}
    <form method="post" className="mt-4 space-y-4" onSubmit={(event) => {
      event.preventDefault(); const startMinute = parseTimeOfDay(form.start); const endMinute = parseTimeOfDay(form.end);
      if (startMinute === null || endMinute === null || !validDate || !validCodes || form.pause === '') return;
      onChange({ ...(shift ? { shiftId: shift.id } : {}), userId: form.userId, date: form.date, slotCode: form.slotCode, positionCode: form.positionCode,
        timing: { startMinute, endMinute, endDayOffset: form.endDayOffset as 0 | 1, breakMinutes: Number(form.pause), plannedBreaks: form.plannedBreaks } });
    }}>
      <fieldset disabled={pending || checking} className="grid min-w-0 gap-3 sm:grid-cols-2">
        <label className="grid min-w-0 gap-1 text-sm sm:col-span-2">Collaborateur<select className={field} value={form.userId} onChange={(event) => setForm({ ...form, userId: event.target.value })} required>{choices.map((member) => <option key={member.id} value={member.id}>{member.name}</option>)}</select></label>
        <label className="grid min-w-0 gap-1 text-sm">Date de service<input className={field} type="date" min={draft.startDate} max={draft.endDate} value={form.date} onChange={(event) => setForm({ ...form, date: event.target.value })} required /></label>
        <label className="grid min-w-0 gap-1 text-sm">Créneau<select className={field} value={form.slotCode} onChange={(event) => { const selected = settings.slots.find((item) => item.code === event.target.value)!; setForm({ ...form, slotCode: selected.code, start: formatTimeOfDay(selected.startMinute), end: formatTimeOfDay(selected.endMinute), endDayOffset: selected.endDayOffset, pause: String(selected.breakMinutes), plannedBreaks: selected.plannedBreaks ?? [] }); }} required>{!settings.slots.some((item) => item.code === form.slotCode) && <option value={form.slotCode} disabled>Créneau à choisir</option>}{settings.slots.map((item) => <option key={item.code} value={item.code}>{item.label}</option>)}</select></label>
        <label className="grid min-w-0 gap-1 text-sm sm:col-span-2">Poste<select className={field} value={form.positionCode} onChange={(event) => setForm({ ...form, positionCode: event.target.value })} required>{!settings.positions.some((item) => item.code === form.positionCode) && <option value={form.positionCode} disabled>Poste à choisir</option>}{settings.positions.map((item) => <option key={item.code} value={item.code}>{item.label}</option>)}</select></label>
        <label className="grid min-w-0 gap-1 text-sm">Début du service<input className={field} type="time" value={form.start} onChange={(event) => setForm({ ...form, start: event.target.value })} required /></label>
        <label className="grid min-w-0 gap-1 text-sm">Fin du service<input className={field} type="time" value={form.end} onChange={(event) => setForm({ ...form, end: event.target.value })} required /></label>
        <label className="grid min-w-0 gap-1 text-sm">Jour de fin<select className={field} value={form.endDayOffset} onChange={(event) => setForm({ ...form, endDayOffset: Number(event.target.value) })}><option value={0}>Même jour</option><option value={1}>Lendemain</option></select></label>
        <label className="grid min-w-0 gap-1 text-sm">Pause (minutes)<input className={field} type="number" min={0} max={240} step={1} disabled={form.plannedBreaks.length > 0} value={form.pause} onChange={(event) => setForm({ ...form, pause: event.target.value })} required /></label>
        <div className="sm:col-span-2"><PlannedBreaksEditor breaks={form.plannedBreaks} startMinute={parseTimeOfDay(form.start) ?? 0} endDayOffset={form.endDayOffset} onChange={(plannedBreaks) => setForm({ ...form, plannedBreaks, pause: String(plannedBreaks.reduce((sum, item) => sum + item.durationMinutes, 0)) })} /></div>
      </fieldset>
      <p className="text-xs text-muted">Horaires en {settings.timezone}. Cette modification concerne uniquement ce service, sans changer le cycle. Un service raccourci ne couvre pas tout le créneau configuré ; la simulation contrôlera l’effet sur les besoins.</p>
      {!validCodes && <Alert level="warning">Choisissez un poste et un créneau définis à cette date.</Alert>}
      <div className="flex flex-wrap gap-2"><Button loading={pending} disabled={checking || !validDate || !validCodes || !form.userId}>Enregistrer le service</Button><Button type="button" variant="secondary" disabled={pending || checking} onClick={closeEditor}>Annuler</Button>{shift && <Button type="button" variant="ghost" disabled={pending || checking} onClick={() => onChange({ shiftId: shift.id, remove: true })}>Retirer ce service</Button>}</div>
    </form>
    {shift && <div className="mt-5 space-y-3 border-t border-line pt-4">
      <Button variant="secondary" loading={checking} disabled={pending || !savedSelection} onClick={() => check(async () => { setSuggestionError(null); setSuggestions(null); try { const result = await suggestPlanningDraftReplacementsAction(draft.id, draft.version, shift.id); if (result.ok) setSuggestions(result.data); else setSuggestionError(result.error); } catch { setSuggestionError('La recherche n’a pas abouti. Réessayez sans modifier le service.'); } })}>Examiner les remplaçants</Button>
      {!savedSelection && <p className="text-xs text-muted">Enregistrez vos modifications avant d’analyser les remplaçants de ce service.</p>}
      {suggestionError && <Alert level="warning">{suggestionError}</Alert>}
      {suggestions && savedSelection && <section aria-label="Suggestions de remplaçants" className="space-y-3"><p className="text-xs text-muted">Disponibilités, compétences, repos et volume vérifiés sur le brouillon et les services voisins. Les propositions sont triées par obstacles créés par le remplacement, points à vérifier puis charge rapportée à la capacité de chacun. Aucun accord de la personne n’est présumé. La simulation complète reste obligatoire.</p><ul className="max-h-72 space-y-3 overflow-y-auto">{suggestions.candidates.map((candidate) => <li key={candidate.userId} className="space-y-2 rounded-control border border-line bg-sunken p-3"><div className="flex flex-wrap items-center justify-between gap-2"><span className="text-sm font-semibold">{candidate.name}</span><Pill tone={candidate.eligible ? candidate.issues.length ? 'warning' : 'success' : 'danger'}>{candidate.eligible ? candidate.issues.length ? 'À vérifier' : 'Aucun obstacle détecté' : 'Indisponible'}</Pill></div>{candidate.plannedMinutes !== null && <p className="text-xs text-muted">{(candidate.plannedMinutes / 60).toLocaleString('fr-FR', { maximumFractionDigits: 1 })} h dans ce brouillon après remplacement{candidate.loadRatio != null ? `, soit ${Math.round(candidate.loadRatio * 100)} % de sa capacité` : ''}.</p>}{candidate.issues.length > 0 && <ul className="space-y-1 text-xs text-muted">{candidate.issues.map((issue) => <li key={issue.code}>{issue.message}</li>)}</ul>}<Button size="sm" variant="secondary" disabled={!candidate.eligible || pending} onClick={() => { setForm({ ...form, userId: candidate.userId }); setSuggestions(null); }}>Choisir {candidate.name}</Button></li>)}</ul>{!suggestions.candidates.length && <p className="text-sm text-muted">Aucun autre membre à examiner dans cette équipe.</p>}</section>}
    </div>}
  </Modal>;
}

export function DraftBoard({ draft, members, pending, error, issues = [], onChange }: { draft: Draft; members: Workspace['members']; pending: boolean; error: string | null; issues?: PlanningIssue[]; onChange: (input: Edit) => void }) {
  const [offset, setOffset] = useState(0);
  const [search, setSearch] = useState('');
  const [compact, setCompact] = useState(false);
  const [draggedId, setDraggedId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const [selection, setSelection] = useState<{ shift?: Shift; userId: string; date: string } | null>(null);
  const lastOffset = Math.floor(diffDays(draft.startDate, draft.endDate) / 7) * 7;
  const activeOffset = Math.min(offset, lastOffset);
  const first = addDays(draft.startDate, activeOffset);
  const last = addDays(first, Math.min(6, diffDays(first, draft.endDate)));
  const dates = Array.from({ length: diffDays(first, last) + 1 }, (_, index) => addDays(first, index));
  const people = useMemo(() => draftBoardPeople(members, draft.shifts), [members, draft.shifts]);
  const matching = people.filter((person) => normalize(person.name).includes(normalize(search.trim())));
  return <section aria-label="Planning visuel du brouillon" className="min-w-0 space-y-4">
    <div className="flex flex-wrap items-end justify-between gap-3"><label className="grid min-w-0 flex-1 gap-1 text-sm sm:max-w-xs">Rechercher dans le brouillon<span className="relative"><Search className="pointer-events-none absolute left-3 top-3.5 h-4 w-4 text-muted" aria-hidden /><input className={`${field} pl-9`} type="search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Nom ou prénom" /></span></label><div className="flex flex-wrap items-center gap-2"><Button size="sm" variant="secondary" aria-pressed={compact} onClick={() => setCompact(!compact)}>Vue compacte</Button><Button size="sm" variant="secondary" disabled={pending || members.length === 0} onClick={() => setSelection({ userId: members[0]?.id ?? '', date: first })}><Plus className="h-4 w-4" aria-hidden />Ajouter un créneau</Button></div></div>
    <div className="flex items-center justify-between gap-2"><Button variant="secondary" size="sm" disabled={activeOffset === 0 || pending} onClick={() => setOffset(Math.max(0, activeOffset - 7))} aria-label="Sept jours précédents du brouillon"><ChevronLeft className="h-4 w-4" aria-hidden /></Button><p role="status" className="text-center text-sm font-medium">{formatRangeFr(first, last)}</p><Button variant="secondary" size="sm" disabled={activeOffset >= lastOffset || pending} onClick={() => setOffset(Math.min(lastOffset, activeOffset + 7))} aria-label="Sept jours suivants du brouillon"><ChevronRight className="h-4 w-4" aria-hidden /></Button></div>
    <p className="text-xs text-muted">Cliquez ou touchez un service pour le modifier. Sur ordinateur, glissez-le vers une personne ou une date ; le formulaire permet le même déplacement au clavier. Les changements restent dans ce brouillon jusqu’à publication.</p>
    <div className="max-w-full overflow-x-auto rounded-control border border-line" tabIndex={0} role="region" aria-label="Tableau du brouillon, défilement horizontal" aria-busy={pending}>
      <table className="w-full border-collapse text-left text-sm"><caption className="sr-only">Services du brouillon par personne du {first} au {last}</caption><thead className="bg-sunken"><tr><th scope="col" className="sticky left-0 z-10 min-w-32 border-b border-line bg-sunken p-3">Personne</th>{dates.map((date) => <th scope="col" key={date} className="min-w-32 border-b border-l border-line p-3 font-medium"><time dateTime={date}>{formatMediumFr(date)}</time></th>)}</tr></thead><tbody>{matching.map((person) => <tr key={person.id}>
        <th scope="row" className="sticky left-0 z-10 max-w-40 border-b border-line bg-raised p-3 align-top"><p className="break-words font-semibold">{person.name}</p><p className="mt-1 text-xs font-normal text-muted">{duration(dates.flatMap((date) => person.byDate.get(date) ?? []))}</p></th>
        {dates.map((date) => { const day = person.byDate.get(date) ?? []; const target = `${person.id}:${date}`; return <td key={date} data-draft-cell={`${person.id}:${date}`} aria-label={`${person.name}, ${formatMediumFr(date)}`} className={`border-b border-l border-line p-1.5 align-top transition-colors ${dropTarget === target ? 'bg-primary-soft ring-2 ring-inset ring-primary' : ''}`} onDragOver={(event) => { if (!pending && draggedId) { event.preventDefault(); event.dataTransfer.dropEffect = 'move'; setDropTarget(target); } }} onDragLeave={(event) => { if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDropTarget(null); }} onDrop={(event) => { event.preventDefault(); const shift = draft.shifts.find((item) => item.id === draggedId); setDraggedId(null); setDropTarget(null); if (!pending && shift && (shift.userId !== person.id || shift.date !== date)) onChange(draftMoveInput(shift, person.id, date)); }}>
          <ul className="space-y-1.5">{day.map((shift) => { const shiftIssues = issues.filter((issue) => issue.shiftId === shift.id || (!issue.shiftId && issue.userId === shift.userId && issue.date === shift.date)); return <li key={shift.id}><button type="button" draggable={!pending} disabled={pending} data-draft-shift={shift.id} aria-label={`Modifier le service de ${person.name}, ${formatMediumFr(date)}, ${shift.slotLabel}`} onClick={() => setSelection({ shift, userId: shift.userId, date: shift.date })} onDragStart={(event) => { event.dataTransfer.setData('application/x-tempo-draft-shift', shift.id); event.dataTransfer.effectAllowed = 'move'; setDraggedId(shift.id); }} onDragEnd={() => { setDraggedId(null); setDropTarget(null); }} className={`w-full rounded-control border text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:opacity-60 ${compact ? 'p-2' : 'p-2.5'} ${shiftIssues.some((issue) => issue.level === 'block') ? 'border-danger/40 bg-danger-soft' : shift.endDayOffset ? 'border-primary/25 bg-primary-soft/30 hover:bg-primary-soft' : 'border-info/25 bg-info-soft/25 hover:bg-info-soft'}`}>
            <span className="flex items-center justify-between gap-1"><span className="flex min-w-0 items-center gap-1 text-xs font-semibold">{shift.endDayOffset > 0 && <Moon className="h-3 w-3 shrink-0" aria-hidden />}<span className="break-words">{shift.slotLabel}</span></span><GripVertical className="hidden h-3 w-3 shrink-0 text-muted sm:block" aria-hidden /><Pencil className="h-3 w-3 shrink-0 text-muted sm:hidden" aria-hidden /></span><span className="mt-1 block whitespace-nowrap text-xs tabular-nums">{formatTimeOfDay(shift.startMinute)}–{formatTimeOfDay(shift.endMinute)}</span>{shift.endDayOffset > 0 && <span className="block text-xs text-primary-ink">Fin le lendemain</span>}{!compact && <span className="mt-1 block break-words text-xs text-muted">{shift.positionLabel}{shift.breakMinutes > 0 ? ` · pause ${shift.breakMinutes} min` : ''}</span>}{shiftIssues.length > 0 && <span className="mt-1 block text-xs font-semibold text-warning">{shiftIssues.length} point{shiftIssues.length > 1 ? 's' : ''} à vérifier</span>}
          </button></li>; })}</ul>
          <button type="button" disabled={pending || !members.some((member) => member.id === person.id)} aria-label={`Ajouter un service pour ${person.name}, ${formatMediumFr(date)}`} className="mt-1 inline-flex min-h-8 w-full items-center justify-center gap-1 rounded-control border border-dashed border-line px-2 text-xs text-muted hover:bg-sunken disabled:opacity-40" onClick={() => setSelection({ userId: person.id, date })}><Plus className="h-3 w-3" aria-hidden />{day.length ? 'Ajouter' : 'Aucun créneau'}</button>
        </td>; })}
      </tr>)}</tbody></table>{!matching.length && <p className="p-4 text-sm text-muted">Aucune personne ne correspond à cette recherche.</p>}
    </div>
    <p className="text-xs text-muted">Une case vide indique seulement qu’aucun service n’est prévu dans le brouillon. Les nuits commencent à la date affichée. Les totaux déduisent les pauses.</p>
    {selection && <ServiceEditor key={`${selection.shift?.id ?? 'new'}:${selection.userId}:${selection.date}`} draft={draft} members={members} initial={selection} pending={pending} error={error} onChange={onChange} close={() => setSelection(null)} />}
  </section>;
}
