'use client';
import { useState, useSyncExternalStore, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { Alert, Button, Card, EmptyState, Pill } from '@/components/ui';
import { addDays, formatMediumFr, formatRangeFr, isValidISODate } from '@/lib/dates';
import type { getTeamPlanningWorkspace, simulateTeamPlanningDraft } from '@/server/services/team-planning';
import { PublishedRotation } from './published-rotation';
import { useUnsavedChanges } from '@/lib/use-unsaved-changes';
import { DraftBoard } from './draft-board';
import { generatePlanningDraftAction, copyPublishedPlanningDraftAction, editPlanningDraftShiftAction, simulatePlanningDraftAction, publishPlanningDraftAction, managePlanningDraftAction, adjustTodayPlanningAction } from './actions';

type Workspace = Awaited<ReturnType<typeof getTeamPlanningWorkspace>>;
type Shift = Workspace['published'][number];
const field = 'h-10 min-w-0 rounded-control border border-line bg-raised px-3 text-sm';
const subscribeToHydration = () => () => undefined;
const clock = (minute: number) => `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;
function ShiftRows({ shifts, remove, disabled, replacementTeamId }: { shifts: Shift[]; remove?: (id: string) => void; disabled?: boolean; replacementTeamId?: string }) {
  return <ul className="divide-y divide-line">{shifts.map((shift) => <li key={shift.id} className="flex flex-wrap items-center justify-between gap-3 py-3" data-shift-id={shift.id}>
    <div className="min-w-0"><p className="font-medium break-words">{shift.userName}</p><p className="text-sm text-muted">{formatMediumFr(shift.date)} · {clock(shift.startMinute)}–{clock(shift.endMinute)}{shift.endDayOffset > 0 ? ' (+1 jour)' : ''} · {shift.slotLabel} · {shift.positionLabel}</p></div>
    {remove && <Button variant="ghost" size="sm" disabled={disabled} onClick={() => remove(shift.id)}>Retirer</Button>}
    {replacementTeamId && <Link href={`/planning-equipe/echanges?equipe=${replacementTeamId}&creneau=${shift.id}`} className="text-sm font-medium text-primary-ink hover:underline">Chercher un remplacement</Link>}
  </li>)}</ul>;
}

function PlanningDraft({ draft, data }: { draft: Workspace['drafts'][number]; data: Workspace }) {
  const router = useRouter();
  const [pending, transition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [simulation, setSimulation] = useState<Awaited<ReturnType<typeof simulateTeamPlanningDraft>> | null>(null);
  const [acknowledged, setAcknowledged] = useState(false);
  const [exceptionReason, setExceptionReason] = useState('');
  const [scenarioName, setScenarioName] = useState(draft.name ?? '');
  const nameDirty = scenarioName !== (draft.name ?? '');
  const { confirmDiscardChanges } = useUnsavedChanges(nameDirty || exceptionReason.trim().length > 0);
  const run = (operation: () => Promise<{ ok: true; data: unknown } | { ok: false; error: string }>) => transition(async () => {
    setError(null); setSimulation(null); setAcknowledged(false);
    try { const result = await operation(); if (!result.ok) setError(result.error); else router.refresh(); }
    catch { setError('La réponse du serveur n’a pas pu être confirmée. Actualisez le brouillon avant de réessayer.'); }
  });
  const simulate = () => transition(async () => {
    setError(null); setAcknowledged(false);
    try { const result = await simulatePlanningDraftAction(draft.id, draft.version);
      if (result.ok) setSimulation(result.data); else { setSimulation(null); setError(result.error); }
    } catch { setSimulation(null); setError('La simulation n’a pas abouti. Réessayez avant de publier.'); }
  });
  const warnings = simulation?.issues.filter((issue) => issue.level === 'warn').length ?? 0;
  return <Card className="space-y-4" aria-label={`Brouillon du ${draft.startDate}`}>
    <div className="flex flex-wrap items-start justify-between gap-3"><div><h3 className="font-semibold">{draft.name || 'Brouillon'} · {formatRangeFr(draft.startDate, draft.endDate)}</h3><p className="text-xs text-muted">Version {draft.version} · {draft.shifts.length} créneaux · paramètres v{draft.configVersion}</p></div><Pill tone="warning">Non publié</Pill></div>
    {error && <Alert level="danger">{error}<Button variant="secondary" size="sm" className="mt-2" onClick={() => { if (confirmDiscardChanges()) router.refresh(); }}>Actualiser le brouillon</Button></Alert>}
    {pending && <p role="status" className="text-sm text-muted">Opération en cours… Le planning publié reste inchangé tant que la publication n’est pas confirmée.</p>}
    <p className="text-xs text-muted">{draft.source === 'published' ? 'Repris du planning publié, avec ses horaires et exceptions. Les besoins sont vérifiés avec les paramètres enregistrés à la reprise.' : 'Généré à partir des cycles et affectations datées.'} Les ajustements ci-dessous sont ponctuels et ne modifient pas les cycles.</p>
    {draft.todayAdjustment && <Alert level="info">Ajustement du jour : seuls les services encore à venir sont modifiables. Les services commencés et les pointages sont conservés. Si un service commence pendant la préparation, recréez l’ajustement avant de publier.</Alert>}
    <form method="post" className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-end" onSubmit={(event) => { event.preventDefault(); run(() => managePlanningDraftAction(draft.id, draft.version, { name: scenarioName })); }}><label className="grid min-w-0 gap-1 text-sm">Nom du scénario<input className={`${field} w-full`} maxLength={100} value={scenarioName} onChange={(event) => setScenarioName(event.target.value)} placeholder="Ex. Renfort du vendredi" /></label><div className="flex min-w-0 flex-wrap gap-2 sm:justify-end"><Button variant="secondary" className="h-auto min-h-10 py-2" disabled={pending || scenarioName === (draft.name ?? '')}>Renommer</Button><Button type="button" variant="ghost" className="h-auto min-h-10 py-2" disabled={pending} onClick={() => { if (!(nameDirty || exceptionReason.trim()) || confirmDiscardChanges()) run(() => managePlanningDraftAction(draft.id, draft.version, { status: 'ARCHIVED' })); }}>Archiver ce brouillon</Button></div></form>
    <DraftBoard key={draft.version} draft={draft} members={data.members} pending={pending} error={error} issues={simulation?.issues} onChange={(input) => run(() => editPlanningDraftShiftAction(draft.id, draft.version, input))} />
    <details><summary className="cursor-pointer text-sm font-medium">Voir et corriger les créneaux</summary><p className="mt-2 text-xs text-muted">Utilisez le tableau ci-dessus pour ouvrir un service et le corriger. La liste permet de relire la période entière.</p><ShiftRows shifts={draft.shifts} /></details>
    <div className="flex flex-wrap gap-2"><Button variant="secondary" loading={pending} onClick={simulate}>Simuler avant publication</Button></div>
    {simulation && <div className="space-y-3 rounded-control border border-line bg-sunken/40 p-4" aria-label="Résultat de la simulation">
      <p className="font-medium">{simulation.canPublish ? 'Aucun point bloquant' : 'Publication bloquée'} · {simulation.shiftCount} créneaux · {(simulation.totalMinutes / 60).toLocaleString('fr-FR', { maximumFractionDigits: 1 })} h planifiées</p>
      {simulation.issues.length > 0 ? <ul className="space-y-2">{simulation.issues.map((issue, index) => <li key={index} className="text-sm"><span className={issue.level === 'block' ? 'text-danger font-medium' : 'text-warning font-medium'}>{issue.level === 'block' ? 'Bloquant' : 'À vérifier'}</span>{' · '}{formatMediumFr(issue.date)}{issue.userId && ` · ${data.members.find((member) => member.id === issue.userId)?.name ?? 'Collaborateur'}`} — {issue.message}</li>)}</ul> : <p className="text-sm text-muted">Les affectations couvrent les besoins configurés et les disponibilités actuelles.</p>}
      {warnings > 0 && <label className="flex items-start gap-2 text-sm"><input type="checkbox" className="mt-1 h-4 w-4" checked={acknowledged} onChange={(event) => setAcknowledged(event.target.checked)} />J’ai vérifié les {warnings} avertissement{warnings > 1 ? 's' : ''} avant publication.</label>}
      {warnings > 0 && <label className="grid gap-1 text-sm">Motif d’acceptation des avertissements<textarea className="min-h-24 rounded-control border border-line bg-raised p-3" minLength={10} maxLength={1000} value={exceptionReason} onChange={(event) => setExceptionReason(event.target.value)} placeholder="Expliquez les vérifications et les dispositions retenues." /><span className="text-xs text-muted">10 à 1 000 caractères. Ce motif et les avertissements sont conservés dans l’historique de publication : n’y mentionnez ni motif d’absence ni information de santé.</span></label>}
      <Button loading={pending} disabled={!simulation.canPublish || (warnings > 0 && (!acknowledged || exceptionReason.trim().length < 10))} onClick={() => { if (!nameDirty || confirmDiscardChanges()) run(() => publishPlanningDraftAction(draft.id, draft.version, simulation.hash, exceptionReason)); }}>Publier ce planning</Button>
      <p className="text-xs text-muted">Remplace les créneaux futurs de cette équipe sur cette période et informe les personnes concernées. Les disponibilités sont revérifiées à la publication.</p>
    </div>}
  </Card>;
}

export function PlanningWorkspace({ data, tomorrow }: { data: Workspace; tomorrow: string }) {
  const router = useRouter();
  const ready = useSyncExternalStore(subscribeToHydration, () => true, () => false);
  const [pending, transition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [publishedView, setPublishedView] = useState<'rotation' | 'list'>(data.settings.mode === 'CYCLE' ? 'rotation' : 'list');
  const [startDate, setStart] = useState(data.start < tomorrow ? tomorrow : data.start);
  const [endDate, setEnd] = useState(data.end < tomorrow ? addDays(tomorrow, 13) : data.end);
  const [scenarioName, setScenarioName] = useState('');
  const [savedPreparation, setSavedPreparation] = useState({ startDate, endDate, scenarioName: '' });
  const { confirmDiscardChanges } = useUnsavedChanges(JSON.stringify({ startDate, endDate, scenarioName }) !== JSON.stringify(savedPreparation));
  const preparationSaved = () => { setScenarioName(''); setSavedPreparation({ startDate, endDate, scenarioName: '' }); router.refresh(); };
  const query = data.draftQuery;
  const pageLink = (page: number) => `/planning-equipe?${new URLSearchParams({ equipe: data.team.id, debut: data.start, fin: data.end, scenarios: query.search, page: String(page), archives: query.status === 'ARCHIVED' ? '1' : '0', periode: query.periodOnly ? '1' : '0' })}#scenarios`;
  const manageArchived = (draft: Workspace['drafts'][number]) => { if (!confirmDiscardChanges()) return; transition(async () => { setError(null); const result = await managePlanningDraftAction(draft.id, draft.version, { status: 'DRAFT' }); if (result.ok) router.push(pageLink(1).replace('archives=1', 'archives=0')); else setError(result.error); }); };
  return <div className="space-y-5">
    {!data.features.team_planning && <Alert level="info">Le planning est désactivé pour cette équipe. Les horaires publiés restent consultables ; les brouillons sont conservés pour une éventuelle reprise.</Alert>}
    <nav aria-label="Opérations d’équipe" className="flex flex-wrap gap-3 text-sm font-medium">{data.canManage && data.features.rotation_groups && <Link href={`/admin/equipes/${data.team.id}/rotations`} className="text-primary-ink hover:underline">Groupes de rotation</Link>}<Link href={`/calendrier?equipe=${data.team.id}`} className="text-primary-ink hover:underline">Calendrier et absences</Link>{data.features.shift_swaps && <Link href={`/planning-equipe/echanges?equipe=${data.team.id}`} className="text-primary-ink hover:underline">Échanges et remplacements</Link>}{data.canManage && data.features.shift_equity && <Link href={`/planning-equipe/equite?equipe=${data.team.id}`} className="text-primary-ink hover:underline">Équité de répartition</Link>}{data.features.attendance && <Link href={`/pointage?teamId=${data.team.id}`} className="text-primary-ink hover:underline">Badgeuse</Link>}{data.canManage && <Link href={`/equipe-maintenant?teamId=${data.team.id}`} className="text-primary-ink hover:underline">Suivi d’équipe</Link>}</nav>
    {data.currentSimulation && <Card className="space-y-3" aria-label="Continuité du planning publié"><h2 className="font-semibold">À couvrir dans le planning publié</h2>
      {data.currentSimulation.issues.length ? <><p className="text-sm text-muted">Disponibilités et compétences revérifiées à l’ouverture, y compris les absences acceptées après publication.</p><ul className="space-y-2">{data.currentSimulation.issues.map((issue, index) => <li key={index} className="text-sm"><span className={issue.level === 'block' ? 'text-danger' : 'text-warning'}>{formatMediumFr(issue.date)}</span>{issue.userId && ` · ${data.members.find((member) => member.id === issue.userId)?.name ?? 'Ancien membre'}`} — {issue.message}</li>)}</ul></> : <p className="text-sm text-muted">Aucun manque détecté sur les jours publiés avec les disponibilités actuelles.</p>}
    </Card>}
    <Card aria-label="Planning publié"><h2 className="mb-2 text-lg font-semibold">{data.canViewTeam ? 'Planning publié de l’équipe' : 'Mes horaires publiés'}</h2>
      <div className="flex flex-wrap items-center justify-between gap-3"><p className="text-xs text-muted">Une nuit est rattachée au jour où elle commence. Les horaires suivent le fuseau indiqué dans l’organisation de l’équipe.</p>{data.canManage && data.features.team_planning && data.published.length > 0 && <a href="#preparer-planning" className="inline-flex min-h-10 items-center rounded-control border border-line px-3 text-sm font-medium text-primary-ink">Corriger via un brouillon</a>}</div>
      {data.published.length ? <div className="mt-4 space-y-4"><div className="flex flex-wrap gap-2" role="group" aria-label="Présentation des horaires"><Button variant={publishedView === 'rotation' ? 'primary' : 'secondary'} size="sm" aria-pressed={publishedView === 'rotation'} onClick={() => setPublishedView('rotation')}>Vue par semaine</Button><Button variant={publishedView === 'list' ? 'primary' : 'secondary'} size="sm" aria-pressed={publishedView === 'list'} onClick={() => setPublishedView('list')}>Liste des créneaux</Button></div>{publishedView === 'rotation' ? <PublishedRotation shifts={data.published} start={data.start} end={data.end} /> : <ShiftRows shifts={data.published} replacementTeamId={data.canManage && data.features.shift_swaps ? data.team.id : undefined} />}</div> : <EmptyState title="Aucun créneau publié sur cette période" description="Les brouillons deviennent visibles à l’équipe après publication." />}
    </Card>
    {data.canManage && data.features.team_planning && <>
      <Card id="preparer-planning" className="scroll-mt-24 space-y-4"><h2 className="text-lg font-semibold">Préparer la prochaine période</h2>
        {error && <Alert level="danger">{error}</Alert>}
        {data.configVersion === 0 ? <Alert level="info">Définissez d’abord les horaires et les besoins dans <Link className="underline" href={`/admin/equipes/${data.team.id}/organisation`}>l’organisation de l’équipe</Link>.</Alert> : <form method="post" onSubmit={(event) => { event.preventDefault(); transition(async () => { setError(null); const result = await generatePlanningDraftAction(data.team.id, { startDate, endDate, configVersion: data.configVersion, name: scenarioName }); if (result.ok) preparationSaved(); else setError(result.error); }); }}>
          <fieldset disabled={!ready} aria-label="Période du brouillon" className="flex min-w-0 flex-wrap items-end gap-3">
          <label className="grid gap-1 text-sm">Début du brouillon<input type="date" className={field} min={tomorrow} value={startDate} onChange={(event) => setStart(event.target.value)} required /></label>
          <label className="grid gap-1 text-sm">Fin du brouillon<input type="date" className={field} min={startDate} max={isValidISODate(startDate) ? addDays(startDate, 61) : undefined} value={endDate} onChange={(event) => setEnd(event.target.value)} required /></label>
          <label className="grid min-w-0 gap-1 text-sm">Nom du nouveau scénario<input className={field} maxLength={100} value={scenarioName} onChange={(event) => setScenarioName(event.target.value)} placeholder="Facultatif" /></label>
          <Button loading={pending}>Générer un brouillon</Button>
          <Button type="button" variant="secondary" loading={pending} disabled={!isValidISODate(startDate) || !isValidISODate(endDate)} onClick={() => transition(async () => {
            setError(null); try { const result = await copyPublishedPlanningDraftAction(data.team.id, { startDate, endDate, configVersion: data.configVersion, name: scenarioName }); if (result.ok) preparationSaved(); else setError(result.error); } catch { setError('La reprise n’a pas pu être confirmée. Actualisez la page avant de réessayer.'); }
          })}>Reprendre le publié en brouillon</Button>
          </fieldset>
        </form>}
        {data.configVersion > 0 && <div className="space-y-2 border-t border-line pt-4"><Button variant="secondary" loading={pending} onClick={() => { if (!confirmDiscardChanges()) return; transition(async () => { setError(null); try { const result = await adjustTodayPlanningAction(data.team.id, data.configVersion); if (result.ok) router.push(`/planning-equipe?equipe=${data.team.id}&debut=${result.data.date}&fin=${result.data.date}#scenarios`); else setError(result.error); } catch { setError('L’ajustement n’a pas pu être confirmé. Actualisez avant de réessayer.'); } }); }}>Ajuster aujourd’hui</Button><p className="text-xs text-muted">Préparez un renfort ou corrigez les services qui n’ont pas commencé. Le passé, les services en cours et les pointages restent intacts.</p></div>}
        <p className="text-xs text-muted">Le bureau suit les demi-journées individuelles ; les cycles suivent les affectations datées. La reprise du publié conserve les ajustements déjà faits sur une période entièrement publiée. Aucun horaire passé n’est réécrit.</p>
      </Card>
      <Card id="scenarios" className="scroll-mt-24 space-y-4" aria-label="Retrouver les scénarios"><h2 className="font-semibold">Tous les scénarios</h2><form className="flex flex-wrap items-end gap-3"><input type="hidden" name="equipe" value={data.team.id} /><input type="hidden" name="debut" value={data.start} /><input type="hidden" name="fin" value={data.end} /><label className="grid min-w-0 flex-1 gap-1 text-sm">Rechercher un nom ou une date<input className={field} type="search" name="scenarios" defaultValue={query.search} maxLength={100} placeholder="Scénario, YYYY-MM-DD…" /></label><label className="grid gap-1 text-sm">État<select className={field} name="archives" defaultValue={query.status === 'ARCHIVED' ? '1' : '0'}><option value="0">En préparation</option><option value="1">Archivés</option></select></label><label className="flex min-h-10 items-center gap-2 text-sm"><input type="checkbox" name="periode" value="1" defaultChecked={query.periodOnly} />Uniquement la période affichée</label><Button variant="secondary">Rechercher</Button></form><p className="text-xs text-muted">Page {query.page} · dix scénarios par page. Les scénarios archivés conservent tous leurs services.</p><nav aria-label="Pages de scénarios" className="flex flex-wrap gap-4 text-sm">{query.page > 1 && <Link className="text-primary-ink underline" href={pageLink(query.page - 1)}>Page précédente</Link>}{query.hasNext && <Link className="text-primary-ink underline" href={pageLink(query.page + 1)}>Page suivante</Link>}</nav></Card>
      {!data.drafts.length && <EmptyState title="Aucun scénario correspondant" description="Changez les filtres ou préparez une nouvelle période." />}
      {data.drafts.map((draft) => draft.status === 'ARCHIVED' ? <Card key={`${draft.id}:${draft.version}`} className="flex flex-wrap items-center justify-between gap-3"><div><h3 className="font-semibold">{draft.name || 'Scénario archivé'} · {formatRangeFr(draft.startDate, draft.endDate)}</h3><p className="text-xs text-muted">{draft.shifts.length} services conservés · version {draft.version}</p></div><Button variant="secondary" loading={pending} onClick={() => manageArchived(draft)}>Restaurer ce scénario</Button></Card> : <PlanningDraft key={draft.id} draft={draft} data={data} />)}
    </>}
  </div>;
}
