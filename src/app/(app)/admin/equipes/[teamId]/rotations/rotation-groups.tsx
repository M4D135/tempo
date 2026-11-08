'use client';

import { useState, useSyncExternalStore, useTransition } from 'react';
import { useUnsavedChanges } from '@/lib/use-unsaved-changes';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { Archive, ArrowRight, CalendarDays, History, Plus, RotateCcw, UsersRound } from 'lucide-react';
import { Alert, Button, Card, EmptyState, Pill, cn } from '@/components/ui';
import { addDays, formatMediumFr, isValidISODate } from '@/lib/dates';
import type { TeamPlanningSettings } from '@/server/domain/team-planning';
import { planningSettingsAt, planningCycle } from '@/lib/team-planning-shared';
import type { SaveTeamRotationGroupInput, TeamRotationGroupsWorkspace } from '@/server/services/team-rotation-groups';
import { RotationPreview } from '../organisation/rotation-preview';
import { offsetForCycleDay } from '../organisation/planning-settings-tools';
import { applyRotationGroupAction, saveRotationGroupAction } from './actions';

type Workspace = TeamRotationGroupsWorkspace;
type Group = Workspace['groups'][number];
const field = 'h-11 w-full min-w-0 rounded-control border border-line bg-raised px-3 text-sm';
const normalize = (text: string) => text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLocaleLowerCase('fr-FR');
const subscribeToHydration = () => () => undefined;
function nextGroupName(groups: Group[]) {
  const names = new Set(groups.map((group) => normalize(group.name)));
  for (const letter of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') if (!names.has(normalize(`Groupe ${letter}`))) return `Groupe ${letter}`;
  return 'Nouveau groupe';
}

function GroupComposition({ data, group, enabled, pending, onDirty, onSave, confirmDiscard }: {
  data: Workspace; group?: Group; enabled: boolean; pending: boolean; onDirty: () => void;
  onSave: (input: SaveTeamRotationGroupInput) => void; confirmDiscard: () => boolean;
}) {
  const ready = useSyncExternalStore(subscribeToHydration, () => true, () => false);
  const [name, setName] = useState(group?.name ?? nextGroupName(data.groups));
  const [userIds, setUserIds] = useState(group?.userIds ?? []);
  const [search, setSearch] = useState('');
  const [limit, setLimit] = useState(20);
  const filtered = data.members.filter((member) => normalize(member.name).includes(normalize(search.trim())));
  const unavailable = userIds.filter((id) => !data.members.some((member) => member.id === id));
  const updatePeople = (ids: string[]) => { setUserIds(ids); onDirty(); };
  const compositionDirty = !!group && (name !== group.name || JSON.stringify([...userIds].sort()) !== JSON.stringify([...group.userIds].sort()));
  const save = () => onSave({ ...(group ? { id: group.id, expectedVersion: group.version } : {}), name, userIds, active: group?.active ?? true });
  return <Card className="space-y-5" aria-label="Composition du groupe">
    <div><h2 className="flex items-center gap-2 text-lg font-semibold"><UsersRound className="h-5 w-5 text-primary-ink" aria-hidden />{group ? 'Composition du groupe' : 'Créer un groupe'}</h2><p className="mt-1 text-sm text-muted">Les personnes choisies recevront le même jour de cycle et le même poste lors d’une application.</p></div>
    <form method="post" className="space-y-4" onSubmit={(event) => { event.preventDefault(); if (enabled) save(); }}>
      <fieldset disabled={!enabled || pending || !ready} aria-label="Modifier la composition" className="space-y-4 disabled:opacity-60">
        <label className="grid gap-1.5 text-sm">Nom du groupe<input className={field} required maxLength={60} value={name} onChange={(event) => { setName(event.target.value); onDirty(); }} /></label>
        <div className="flex flex-wrap items-end justify-between gap-3"><label className="grid min-w-0 flex-1 gap-1.5 text-sm">Rechercher dans les membres<input className={field} type="search" value={search} onChange={(event) => { setSearch(event.target.value); setLimit(20); }} placeholder="Nom ou prénom" /></label><p className="pb-3 text-sm font-medium" role="status">{userIds.length} personne{userIds.length > 1 ? 's' : ''} sélectionnée{userIds.length > 1 ? 's' : ''}</p></div>
        {unavailable.length > 0 && <Alert level="warning">{unavailable.length} personne{unavailable.length > 1 ? 's ne sont plus proposées' : ' n’est plus proposée'} dans l’équipe. Vérifiez la composition avant de l’appliquer.<Button type="button" variant="secondary" className="mt-2 h-auto min-h-10 py-2" onClick={() => updatePeople(userIds.filter((id) => !unavailable.includes(id)))}>Retirer les personnes indisponibles</Button></Alert>}
        <div className="flex flex-wrap gap-2"><Button type="button" size="sm" variant="secondary" disabled={!filtered.length} onClick={() => updatePeople([...new Set([...userIds, ...filtered.map((member) => member.id)])])}>Sélectionner les résultats</Button><Button type="button" size="sm" variant="ghost" disabled={!userIds.length} onClick={() => updatePeople([])}>Vider la sélection</Button></div>
        <fieldset className="rounded-control border border-line p-3"><legend className="px-2 text-xs font-medium text-muted">Membres du groupe</legend><div className="grid gap-1 sm:grid-cols-2">{filtered.slice(0, limit).map((member) => <label key={member.id} className={cn('flex min-h-11 min-w-0 cursor-pointer items-center gap-3 rounded-control px-3 py-2 text-sm', userIds.includes(member.id) ? 'bg-primary-soft text-primary-ink' : 'hover:bg-sunken')}><input type="checkbox" className="h-4 w-4 shrink-0" checked={userIds.includes(member.id)} onChange={(event) => updatePeople(event.target.checked ? [...userIds, member.id] : userIds.filter((id) => id !== member.id))} /><span className="break-words">{member.name}</span></label>)}</div>{!filtered.length && <p className="p-2 text-sm text-muted">{data.members.length ? 'Aucune personne ne correspond à cette recherche.' : 'Aucun membre actif disponible dans cette équipe.'}</p>}</fieldset>
        {filtered.length > limit && <Button type="button" variant="secondary" size="sm" onClick={() => setLimit((value) => value + 20)}>Afficher les membres suivants</Button>}
        <p className="text-xs text-muted">La composition peut être préparée vide. Une personne peut appartenir à plusieurs groupes ; des affectations qui se chevauchent seront refusées lors de l’application.</p>
        <Button loading={pending} disabled={!name.trim() || unavailable.length > 0}>{group ? 'Enregistrer la composition' : 'Créer le groupe'}</Button>
      </fieldset>
    </form>
    {group && <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-4"><p className="max-w-lg text-xs text-muted">Modifier ou archiver ce groupe conserve les applications précédentes et les horaires déjà publiés.</p><Button type="button" variant="ghost" disabled={!enabled || pending} onClick={() => { if (!compositionDirty || confirmDiscard()) onSave({ id: group.id, expectedVersion: group.version, name: group.name, userIds: group.userIds, active: !group.active }); }}>{group.active ? <Archive className="h-4 w-4" aria-hidden /> : <RotateCcw className="h-4 w-4" aria-hidden />}{group.active ? 'Archiver le groupe' : 'Réactiver le groupe'}</Button></div>}
  </Card>;
}

function GroupApplication({ data, group, enabled, tomorrow, dirty, pending, onApply }: {
  data: Workspace; group: Group; enabled: boolean; tomorrow: string; dirty: boolean; pending: boolean;
  onApply: (input: Parameters<typeof applyRotationGroupAction>[1], saved: () => void) => void;
}) {
  const ready = useSyncExternalStore(subscribeToHydration, () => true, () => false);
  const latest = data.revisions.at(-1);
  const initialDate = latest && latest.effectiveFrom > tomorrow ? latest.effectiveFrom : tomorrow;
  const [startDate, setStartDate] = useState(initialDate);
  const [endDate, setEndDate] = useState(addDays(initialDate, 27));
  const [cycleCode, setCycleCode] = useState('');
  const [firstCycleDay, setFirstCycleDay] = useState(1);
  const [positionCode, setPositionCode] = useState(latest?.settings.positions[0]?.code ?? '');
  const period = { startDate, endDate, firstCycleDay, cycleCode, positionCode };
  const [savedPeriod, setSavedPeriod] = useState(period);
  useUnsavedChanges(JSON.stringify(period) !== JSON.stringify(savedPeriod));
  let settings: TeamPlanningSettings | null = null;
  if (isValidISODate(startDate)) { try { settings = planningSettingsAt(data.revisions, startDate); } catch { /* La révision enregistrée doit couvrir le début. */ } }
  const chosenCycleCode = settings?.namedCycles?.some((cycle) => cycle.code === cycleCode) ? cycleCode : null;
  const selectedCycle = settings ? planningCycle(settings, chosenCycleCode) : null;
  const day = Math.max(1, Math.min(firstCycleDay, selectedCycle?.days.length ?? 1));
  const position = settings?.positions.some((item) => item.code === positionCode) ? positionCode : settings?.positions[0]?.code ?? '';
  const validPeriod = isValidISODate(startDate) && startDate >= tomorrow && (!endDate || (isValidISODate(endDate) && endDate >= startDate));
  const canApply = enabled && ready && group.active && group.userIds.length > 0 && settings?.mode === 'CYCLE' && validPeriod && !dirty;
  const offset = settings?.mode === 'CYCLE' ? offsetForCycleDay(settings, startDate, day, chosenCycleCode) : 0;
  return <Card className="space-y-5 border-primary/25" aria-label="Appliquer le groupe à une période">
    <div><h2 className="flex items-center gap-2 text-lg font-semibold"><CalendarDays className="h-5 w-5 text-primary-ink" aria-hidden />Appliquer le groupe à une période</h2><p className="mt-1 text-sm text-muted"><strong className="font-medium text-fg">{group.name}</strong> · {group.userIds.length} personne{group.userIds.length > 1 ? 's' : ''} dans la composition enregistrée.</p></div>
    {dirty && <Alert level="info">Enregistrez d’abord les changements de composition, ou sélectionnez de nouveau le groupe pour les abandonner.</Alert>}
    {!group.active && <Alert level="info">Ce groupe est archivé. Réactivez-le pour préparer une nouvelle période.</Alert>}
    {!group.userIds.length && <Alert level="info">Ajoutez des personnes à la composition avant de l’appliquer.</Alert>}
    <form method="post" className="space-y-4" onSubmit={(event) => { event.preventDefault(); if (canApply) onApply({ groupId: group.id, expectedVersion: group.version, configVersion: data.configVersion, startDate, endDate: endDate || null, firstCycleDay: day, cycleCode: chosenCycleCode, positionCode: position }, () => setSavedPeriod(period)); }}>
      <fieldset disabled={!enabled || pending || !ready} aria-label="Modifier la période du groupe" className="grid gap-3 sm:grid-cols-2 disabled:opacity-60">
        <label className="grid gap-1.5 text-sm">Début de la période<input className={field} type="date" required min={tomorrow} value={startDate} onChange={(event) => setStartDate(event.target.value)} /></label>
        <label className="grid gap-1.5 text-sm">Fin de la période (facultative)<input className={field} type="date" min={startDate} value={endDate} onChange={(event) => setEndDate(event.target.value)} /></label>
        {settings?.mode === 'CYCLE' && <label className="grid gap-1.5 text-sm">Cycle du groupe<select className={field} value={chosenCycleCode ?? ''} onChange={(event) => { setCycleCode(event.target.value); setFirstCycleDay(1); }}><option value="">Cycle initial</option>{settings.namedCycles?.map((cycle) => <option key={cycle.code} value={cycle.code}>{cycle.label}</option>)}</select></label>}
        {settings?.mode === 'CYCLE' && <label className="grid gap-1.5 text-sm">Premier jour du cycle pour le groupe<select className={field} value={day} onChange={(event) => setFirstCycleDay(Number(event.target.value))}>{selectedCycle!.days.map((slot, index) => <option value={index + 1} key={index}>Jour {index + 1} · {settings.slots.find((item) => item.code === slot)?.label ?? 'Repos'}</option>)}</select></label>}
        {settings && <label className="grid gap-1.5 text-sm">Poste du groupe<select className={field} value={position} onChange={(event) => setPositionCode(event.target.value)}>{settings.positions.map((item) => <option key={item.code} value={item.code}>{item.label}</option>)}</select></label>}
      </fieldset>
      {!settings || settings.mode !== 'CYCLE' ? <Alert level="info">Enregistrez une organisation en cycle couvrant cette période dans <Link className="underline" href={`/admin/equipes/${data.team.id}/organisation`}>les horaires de l’équipe</Link>. Le bureau reste géré par les rythmes et affectations individuels.</Alert> : <>
        {validPeriod && <RotationPreview title="Aperçu de la rotation du groupe" settings={settings} startDate={startDate} endDate={endDate || undefined} offset={offset} cycleCode={chosenCycleCode} positionCode={position} revisions={data.revisions} />}
        <p className="text-sm text-muted">Chaque personne commencera au jour {day} du cycle. Une affectation existante sur la période bloque l’application entière ; aucune affectation n’est remplacée automatiquement.</p>
      </>}
      <Button className="h-auto min-h-11 py-2" loading={pending} disabled={!canApply}>Appliquer le cycle au groupe</Button>
      <p className="text-xs text-muted">Cette étape enregistre les affectations. Préparez ensuite le brouillon, contrôlez les disponibilités et publiez les horaires pour les rendre visibles aux personnes concernées.</p>
    </form>
  </Card>;
}

export function RotationGroups({ data, enabled, tomorrow }: { data: Workspace; enabled: boolean; tomorrow: string }) {
  const router = useRouter();
  const [pending, transition] = useTransition();
  const [selectedId, setSelectedId] = useState<string | null>(data.groups.find((group) => group.active)?.id ?? data.groups[0]?.id ?? null);
  const [selectionVersion, setSelectionVersion] = useState(0);
  const [dirty, setDirty] = useState(false);
  const { confirmDiscardChanges } = useUnsavedChanges(dirty);
  const [showArchived, setShowArchived] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [appliedPeriod, setAppliedPeriod] = useState<{ start: string; end: string } | null>(null);
  const group = data.groups.find((item) => item.id === selectedId);
  const shown = data.groups.filter((item) => showArchived || item.active);
  const select = (id: string | null) => { if (!confirmDiscardChanges()) return; setSelectedId(id); setSelectionVersion((version) => version + 1); setDirty(false); setError(null); setSuccess(null); setAppliedPeriod(null); };
  const save = (input: SaveTeamRotationGroupInput) => transition(async () => {
    if (!enabled) return;
    setError(null); setSuccess(null); setAppliedPeriod(null);
    try { const result = await saveRotationGroupAction(data.team.id, input); if (!result.ok) setError(result.error); else { setSelectedId(result.data.id); setDirty(false); setSuccess(input.id ? 'Groupe mis à jour. Les applications précédentes sont conservées.' : 'Groupe créé. Vous pouvez maintenant lui appliquer une période.'); router.refresh(); } }
    catch { setError('La réponse du serveur n’est pas arrivée. Actualisez la page pour vérifier le groupe avant de recommencer.'); }
  });
  const apply = (input: Parameters<typeof applyRotationGroupAction>[1], saved: () => void) => transition(async () => {
    if (!enabled) return;
    setError(null); setSuccess(null); setAppliedPeriod(null);
    try { const result = await applyRotationGroupAction(data.team.id, input); if (!result.ok) setError(result.error); else { saved(); setDirty(false); setSuccess(`${result.data.count} affectation${result.data.count > 1 ? 's' : ''} enregistrée${result.data.count > 1 ? 's' : ''}. Le planning est prêt à être préparé.`); setAppliedPeriod({ start: input.startDate, end: input.endDate && input.endDate < addDays(input.startDate, 27) ? input.endDate : addDays(input.startDate, 27) }); router.refresh(); } }
    catch { setError('La réponse du serveur n’est pas arrivée. Vérifiez l’historique des applications avant de recommencer.'); }
  });
  return <div className="space-y-6">
    {!enabled && <Alert level="info">Les groupes de rotation sont désactivés pour cette équipe. Les compositions et l’historique restent consultables ; la création, la modification et l’application des groupes sont suspendues. <Link href={`/admin/fonctionnalites?teamId=${encodeURIComponent(data.team.id)}`} className="font-medium underline">Fonctionnalités de cette équipe</Link></Alert>}
    <Card className="space-y-4"><div className="flex flex-wrap items-center justify-between gap-3"><div><h2 className="text-lg font-semibold">Les groupes de {data.team.name}</h2><p className="mt-1 text-sm text-muted">Une composition enregistrée, plusieurs périodes possibles et un historique conservé.</p></div><Button variant="secondary" disabled={!enabled || pending} onClick={() => select(null)}><Plus className="h-4 w-4" aria-hidden />Nouveau groupe</Button></div>
      <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4" role="group" aria-label="Choisir un groupe">{shown.map((item) => <button key={item.id} disabled={pending} type="button" aria-pressed={selectedId === item.id} onClick={() => select(item.id)} className={cn('min-w-0 rounded-control border p-4 text-left transition-colors disabled:opacity-50', selectedId === item.id ? 'border-primary/40 bg-primary-soft text-primary-ink' : 'border-line bg-raised hover:bg-sunken')}><span className="flex items-start justify-between gap-2"><span className="break-words font-semibold">{item.name}</span>{!item.active && <Pill>Archivé</Pill>}</span><span className="mt-1 block text-xs text-muted">{item.userIds.length} personne{item.userIds.length > 1 ? 's' : ''}</span></button>)}</div>
      {!shown.length && <p className="text-sm text-muted">{enabled ? 'Créez le premier groupe, par exemple A, B ou C, puis sélectionnez ses membres.' : 'Aucun groupe actif enregistré.'}</p>}
      {data.groups.some((item) => !item.active) && <label className="inline-flex min-h-10 items-center gap-2 text-sm text-muted"><input type="checkbox" checked={showArchived} onChange={(event) => setShowArchived(event.target.checked)} />Afficher les groupes archivés</label>}
    </Card>
    {error && <Alert level="danger">{error}</Alert>}{success && <Alert level="success">{success}{appliedPeriod && <Link className="mt-2 flex items-center gap-2 font-medium underline" href={`/planning-equipe?equipe=${encodeURIComponent(data.team.id)}&debut=${appliedPeriod.start}&fin=${appliedPeriod.end}`}>Préparer le planning de cette période<ArrowRight className="h-4 w-4" aria-hidden /></Link>}</Alert>}
    <GroupComposition key={`${group?.id ?? 'new'}:${group?.version ?? 0}:${selectionVersion}`} data={data} group={group} enabled={enabled} pending={pending} onDirty={() => setDirty(true)} onSave={save} confirmDiscard={confirmDiscardChanges} />
    {group && <GroupApplication key={`${group.id}:${data.configVersion}`} data={data} group={group} enabled={enabled} tomorrow={tomorrow} dirty={dirty} pending={pending} onApply={apply} />}
    <Card className="space-y-4" aria-label="Historique des applications de groupes"><div><h2 className="flex items-center gap-2 text-lg font-semibold"><History className="h-5 w-5 text-primary-ink" aria-hidden />Historique des applications</h2><p className="mt-1 text-sm text-muted">La composition et le décalage retenus à chaque application restent conservés, même si le groupe change ensuite.</p></div>
      {data.history.length ? <ul className="divide-y divide-line">{data.history.map((item) => <li key={item.id} className="flex flex-wrap items-start justify-between gap-3 py-3"><div className="min-w-0"><p className="break-words font-medium">{item.groupName} · {item.assignmentCount} personne{item.assignmentCount > 1 ? 's' : ''}</p><p className="mt-1 text-sm text-muted">Du {formatMediumFr(item.startDate)} {item.endDate ? `au ${formatMediumFr(item.endDate)}` : 'sans date de fin'} · {item.cycleLabel ?? 'Cycle initial'} · jour {item.firstCycleDay} au début</p><p className="mt-1 text-xs text-muted">Groupe v{item.groupVersion} · horaires v{item.configVersion}</p></div><Link href={`/planning-equipe?equipe=${encodeURIComponent(data.team.id)}&debut=${item.startDate}&fin=${item.endDate && item.endDate < addDays(item.startDate, 27) ? item.endDate : addDays(item.startDate, 27)}`} className="text-sm font-medium text-primary-ink underline underline-offset-2">Ouvrir la période</Link></li>)}</ul> : <EmptyState title="Aucune application enregistrée" description={enabled ? "Appliquez un groupe à une période pour préparer les affectations de ses membres." : "Aucune période n’a été appliquée à un groupe de cette équipe."} />}
      {data.historyTruncated && <p className="text-xs text-muted">Les 50 dernières applications sont affichées. Les affectations plus anciennes restent conservées dans l’organisation de l’équipe.</p>}
    </Card>
  </div>;
}
