'use client';
import { useState, useSyncExternalStore, useTransition } from 'react';
import { useUnsavedChanges } from '@/lib/use-unsaved-changes';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { ArrowRight, Building2, CalendarClock, Check, Clock3, History, Moon, Repeat2, ShieldCheck, Sunrise, Users, type LucideIcon } from 'lucide-react';
import { Alert, Button, Card } from '@/components/ui';
import type { TeamPlanningSettings } from '@/server/domain/team-planning';
import { planningSettingsAt, planningCycle } from '@/lib/team-planning-shared';
import { WORKING_TIME_REFERENCES, workingTimeSettingNotices } from '@/server/domain/working-time';
import type { getTeamPlanningWorkspace } from '@/server/services/team-planning';
import { saveCycleAssignmentAction, savePlanningConfigAction } from '@/app/(app)/planning-equipe/actions';
import { addDays, formatMediumFr, isValidISODate } from '@/lib/dates';
import { formatTimeOfDay, parseTimeOfDay } from '@/lib/time-of-day';
import { AdvancedPlanningSettings } from './advanced-settings';
import { PlannedBreaksEditor } from '@/app/(app)/planning-equipe/planned-breaks-editor';
import { RotationPreview } from './rotation-preview';
import { cycleDayAt, offsetForCycleDay, preparePlanningPreset, type PlanningPreset } from './planning-settings-tools';

type Workspace = Awaited<ReturnType<typeof getTeamPlanningWorkspace>>;
const field = 'h-11 w-full min-w-0 rounded-control border border-line bg-raised px-3 text-sm transition-colors hover:border-primary/35 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/25';
const subscribeToHydration = () => () => undefined;
function SectionHeading({ title, caption, icon: Icon }: { title: string; caption?: string; icon: LucideIcon }) {
  return <div className="flex items-start gap-3"><span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-control bg-primary-soft text-primary-ink"><Icon className="h-5 w-5" aria-hidden /></span><div className="min-w-0">{caption && <p className="mb-1 text-xs font-semibold uppercase tracking-wide text-muted">{caption}</p>}<h2 className="font-semibold tracking-tight">{title}</h2></div></div>;
}
function TimeInput({ label, value, resetVersion, onChange }: { label: string; value: number; resetVersion: number; onChange: (minute: number) => void }) {
  const [draft, setDraft] = useState({ source: value, resetVersion, text: formatTimeOfDay(value) });
  // Synchroniser un nouvel horaire ou un exemple sans recréer le champ focalisé.
  // Une saisie vide garde son brouillon et required ; aucune valeur NaN ne remonte.
  if (draft.source !== value || draft.resetVersion !== resetVersion) {
    setDraft({ source: value, resetVersion, text: formatTimeOfDay(value) });
  }
  return <label className="grid gap-1 text-sm">{label}<input className={field} type="time" required value={draft.text} onChange={(event) => {
    const minute = parseTimeOfDay(event.target.value);
    setDraft({ source: minute ?? value, resetVersion, text: event.target.value });
    if (minute !== null) onChange(minute);
  }} /></label>;
}

export function TeamPlanningSettingsForm({ data, tomorrow }: { data: Workspace; tomorrow: string }) {
  const router = useRouter();
  const planningEnabled = data.features.team_planning;
  // Les premières saisies doivent attendre l’installation des gestionnaires client.
  const ready = useSyncExternalStore(subscribeToHydration, () => true, () => false);
  const latestRevision = data.revisions.at(-1);
  const initialSettings = latestRevision?.settings ?? data.settings;
  const initialDate = latestRevision && latestRevision.effectiveFrom > tomorrow ? latestRevision.effectiveFrom : tomorrow;
  const [settings, setSettings] = useState(initialSettings);
  const [selectedPreset, setSelectedPreset] = useState<PlanningPreset | null>(null);
  const [timeResetVersion, setTimeResetVersion] = useState(0);
  const [effectiveFrom, setEffectiveFrom] = useState(initialDate);
  const [pending, transition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  // Constat G6 et révisions datées : avertissement du serveur, confirmé pour
  // ces réglages précis ; tout changement le fait relire.
  const [revisionWarning, setRevisionWarning] = useState<{ key: string; message: string } | null>(null);
  const [revisionConfirmed, setRevisionConfirmed] = useState(false);
  const [assignment, setAssignment] = useState({ userId: data.members[0]?.id ?? '', startDate: initialDate, endDate: '', cycleDay: 1, cycleCode: '', positionCode: initialSettings.positions[0].code });
  const [endingDates, setEndingDates] = useState<Record<string, string>>({});
  const endingDatesDirty = Object.values(endingDates).some(Boolean);
  const settingsDirty = JSON.stringify(settings) !== JSON.stringify(initialSettings) || effectiveFrom !== initialDate;
  const assignmentDirty = JSON.stringify(assignment) !== JSON.stringify({ userId: data.members[0]?.id ?? '', startDate: initialDate, endDate: '', cycleDay: 1, cycleCode: '', positionCode: initialSettings.positions[0].code });
  const { confirmDiscardChanges } = useUnsavedChanges(settingsDirty || assignmentDirty || endingDatesDirty);
  const run = (operation: () => Promise<{ ok: true; data: unknown } | { ok: false; error: string }>, message: string) => transition(async () => { setError(null); setSuccess(null); const result = await operation(); if (!result.ok) setError(result.error); else { setSuccess(message); router.refresh(); } });
  const setSlot = (index: number, patch: Partial<TeamPlanningSettings['slots'][number]>) => setSettings({ ...settings, slots: settings.slots.map((slot, i) => i === index ? { ...slot, ...patch } : slot) });
  const setPosition = (index: number, patch: Partial<TeamPlanningSettings['positions'][number]>) => setSettings({ ...settings, positions: settings.positions.map((position, i) => i === index ? { ...position, ...patch } : position) });
  const proposedPreset = selectedPreset ? preparePlanningPreset(settings, selectedPreset, effectiveFrom) : null;
  const missingMinimums = settings.positions.flatMap((position) => settings.slots.filter((slot) => !Number.isFinite(position.minimumBySlot[slot.code])).map((slot) => `${position.label} · ${slot.label}`));
  let assignmentSettings: TeamPlanningSettings | null = null;
  if (isValidISODate(assignment.startDate)) {
    try { assignmentSettings = planningSettingsAt(data.revisions, assignment.startDate); } catch { /* Aucune révision enregistrée pour cette date. */ }
  }
  const selectedCycle = assignmentSettings ? planningCycle(assignmentSettings, assignmentSettings.namedCycles?.some((cycle) => cycle.code === assignment.cycleCode) ? assignment.cycleCode : null) : null;
  const chosenCycleCode = assignmentSettings?.namedCycles?.some((cycle) => cycle.code === assignment.cycleCode) ? assignment.cycleCode : null;
  const assignmentDay = Math.min(selectedCycle?.days.length ?? 1, Math.max(1, assignment.cycleDay));
  const assignmentOffset = assignmentSettings?.mode === 'CYCLE' ? offsetForCycleDay(assignmentSettings, assignment.startDate, assignmentDay, chosenCycleCode) : 0;
  const assignmentPosition = assignmentSettings?.positions.some((position) => position.code === assignment.positionCode) ? assignment.positionCode : assignmentSettings?.positions[0].code ?? '';
  const previewStart = isValidISODate(effectiveFrom) ? effectiveFrom : tomorrow;
  // Constat R2 : aide quand un repère s'écarte des valeurs du Code du travail.
  const workingTimeNotices = workingTimeSettingNotices(settings);
  const reference = WORKING_TIME_REFERENCES;
  const minutesField = (value: string) => Math.round(Number(value) * 60);
  return <fieldset disabled={!ready} aria-label="Configuration de l’organisation" className="min-w-0 space-y-6">
    <nav aria-label="Étapes de configuration" className="flex flex-wrap gap-2 text-xs font-medium">
      {[['organisation-mode', '1', 'Organisation'], ['organisation-horaires', '2', 'Horaires et rotation'], ['organisation-besoins', '3', 'Besoins et repères'], ...(data.configVersion > 0 ? [['organisation-affectations', '4', 'Affectations']] : [])].map(([id, number, label]) => <a key={id} href={`#${id}`} className="inline-flex min-h-9 items-center gap-2 rounded-full border border-line bg-raised px-3 text-muted transition-colors hover:border-primary/40 hover:text-primary-ink"><span aria-hidden className="flex h-5 w-5 items-center justify-center rounded-full bg-sunken text-xs font-semibold">{number}</span>{label}</a>)}
    </nav>
    {error && <Alert level="danger">{error}</Alert>}{success && <Alert level="success">{success}</Alert>}
    {!planningEnabled && <Alert level="info">Le planning d’équipe est désactivé. Vous pouvez préparer les paramètres et les cycles ; les affectations sont consultables mais leur modification et les nouveaux brouillons sont suspendus. <Link href={`/admin/fonctionnalites?teamId=${encodeURIComponent(data.team.id)}`} className="font-medium underline">Fonctionnalités de cette équipe</Link></Alert>}
    <Card id="organisation-mode" className="scroll-mt-24 space-y-5 border-primary/20" aria-label="Choisir un exemple d’organisation"><SectionHeading title="Une organisation adaptée à l’équipe" caption="01 · Choisir une base" icon={Building2} />
      <p className="text-sm text-muted">Choisissez un exemple, vérifiez ses changements puis appliquez-le au formulaire. Vous pourrez ajuster les horaires et les repos avant d’enregistrer.</p>
      {latestRevision && <p className="text-xs text-muted">Le formulaire reprend la version {latestRevision.version}, applicable le {formatMediumFr(latestRevision.effectiveFrom)}. {latestRevision.effectiveFrom >= tomorrow ? 'Cette révision est programmée pour plus tard.' : 'Une nouvelle sauvegarde crée une révision datée.'}</p>}
      <div className="grid gap-3 sm:grid-cols-3">
        <Button className="h-14 justify-start gap-3 border-primary/20 aria-pressed:bg-primary-soft aria-pressed:text-primary-ink" variant="secondary" aria-pressed={selectedPreset === 'OFFICE'} onClick={() => setSelectedPreset('OFFICE')}><Building2 className="h-5 w-5 shrink-0" aria-hidden />Bureau</Button>
        <Button className="h-14 justify-start gap-3 border-primary/20 aria-pressed:bg-primary-soft aria-pressed:text-primary-ink" variant="secondary" aria-pressed={selectedPreset === '2x8'} onClick={() => setSelectedPreset('2x8')}><Sunrise className="h-5 w-5 shrink-0" aria-hidden />Exemple 2×8</Button>
        <Button className="h-14 justify-start gap-3 border-primary/20 aria-pressed:bg-primary-soft aria-pressed:text-primary-ink" variant="secondary" aria-pressed={selectedPreset === '3x8'} onClick={() => setSelectedPreset('3x8')}><Moon className="h-5 w-5 shrink-0" aria-hidden />Exemple 3×8</Button>
      </div>
      {proposedPreset && <div className="space-y-3 rounded-control border border-line bg-sunken p-4">
        <p className="text-sm font-medium">{selectedPreset === 'OFFICE' ? 'Bureau : matin et après-midi, selon le rythme individuel.' : selectedPreset === '2x8' ? '2×8 : deux matins, deux après-midi, deux repos.' : '3×8 : deux matins, deux après-midi, deux nuits, quatre repos.'}</p>
        <p className="text-sm text-muted">Les créneaux et la séquence du cycle seront remplacés. Vos postes, compétences, seuils de repos et de volume, règles de couverture, fuseau et gestion des jours fériés sont conservés. Les minima des créneaux correspondants sont repris.</p>
        {proposedPreset.missingMinimums.length > 0 && <p className="text-sm text-warning">{proposedPreset.missingMinimums.length} minimum(s) sans correspondance devront être renseignés avant l’enregistrement ; aucune valeur n’est choisie à votre place.</p>}
        <p className="text-xs text-muted">Le jour 1 prendra la date d’application choisie : à partir de cette date, les affectations en cours suivront la nouvelle séquence. Aucun horaire déjà publié ne change ; l’enregistrement demandera une confirmation si des affectations en cours sont décalées.</p>
        <div className="flex flex-wrap gap-2"><Button disabled={pending || !isValidISODate(effectiveFrom)} onClick={() => { setSettings(proposedPreset.settings); setTimeResetVersion((version) => version + 1); setSelectedPreset(null); setError(null); setSuccess(null); }}>Appliquer au formulaire</Button><Button variant="ghost" onClick={() => setSelectedPreset(null)}>Annuler le choix</Button></div>
      </div>}
    </Card>
    <form method="post" className="space-y-5" onSubmit={(event) => { event.preventDefault(); if ((assignmentDirty || endingDatesDirty) && !confirmDiscardChanges()) return; if (missingMinimums.length) { setError('Renseignez les minima des nouveaux créneaux avant d’enregistrer.'); return; } const key = JSON.stringify([effectiveFrom, settings]); const confirmed = revisionConfirmed && revisionWarning?.key === key;
      transition(async () => { setError(null); setSuccess(null); const result = await savePlanningConfigAction(data.team.id, data.configVersion, effectiveFrom, settings, confirmed);
        if (!result.ok) { if ('code' in result && result.code === 'revision_confirmation') { setRevisionWarning({ key, message: result.error }); setRevisionConfirmed(false); } else setError(result.error); return; }
        setRevisionWarning(null); setRevisionConfirmed(false); setSuccess('Nouvelle révision enregistrée. Générez et simulez un brouillon pour l’appliquer au planning.'); router.refresh(); }); }}>
      <Card className="grid gap-4 border-dashed sm:grid-cols-3">
        <label className="grid gap-1.5 text-sm">Applicable à partir du<input className={field} type="date" min={tomorrow} required value={effectiveFrom} onChange={(event) => setEffectiveFrom(event.target.value)} /></label>
        <label className="grid gap-1.5 text-sm">Organisation<select className={field} value={settings.mode} onChange={(event) => setSettings({ ...settings, mode: event.target.value as 'OFFICE' | 'CYCLE' })}><option value="OFFICE">Bureau · rythme individuel</option><option value="CYCLE">Cycle tournant</option></select></label>
        <label className="grid gap-1.5 text-sm">Fuseau de l’équipe<input className={field} value={settings.timezone} onChange={(event) => setSettings({ ...settings, timezone: event.target.value })} placeholder="Europe/Paris" required /></label>
      </Card>
      <Card id="organisation-horaires" className="scroll-mt-24 space-y-5"><SectionHeading title="Créneaux de travail" caption="02 · Définir les horaires" icon={Clock3} />
        {settings.mode === 'OFFICE' && <p className="text-xs text-muted">Définissez séparément matin et après-midi (frontière à midi). Le rythme individuel choisit les demi-journées travaillées.</p>}
        {settings.slots.map((slot, index) => <fieldset key={slot.code} className={`grid gap-3 rounded-control border border-l-4 p-4 sm:grid-cols-2 lg:grid-cols-6 ${slot.endDayOffset ? 'border-line border-l-primary bg-primary-soft/15' : 'border-line border-l-info bg-sunken/30'}`}><legend className="px-2 text-xs font-semibold text-muted">Créneau {slot.code}</legend>
          <label className="grid gap-1 text-sm sm:col-span-2">Libellé<input className={field} value={slot.label} required maxLength={60} onChange={(event) => setSlot(index, { label: event.target.value })} /></label>
          <TimeInput key={`${slot.code}:start`} label="Début" value={slot.startMinute} resetVersion={timeResetVersion} onChange={(startMinute) => setSlot(index, { startMinute })} />
          <TimeInput key={`${slot.code}:end`} label="Fin" value={slot.endMinute} resetVersion={timeResetVersion} onChange={(endMinute) => setSlot(index, { endMinute })} />
          <label className="grid gap-1 text-sm">Jour de fin<select className={field} value={slot.endDayOffset} onChange={(event) => setSlot(index, { endDayOffset: Number(event.target.value) as 0 | 1 })}><option value={0}>Même jour</option><option value={1}>Lendemain</option></select></label>
          <label className="grid gap-1 text-sm">Pause (minutes)<input className={field} type="number" min={0} max={240} disabled={!!slot.plannedBreaks?.length} value={slot.breakMinutes} onChange={(event) => setSlot(index, { breakMinutes: Number(event.target.value) })} /></label>
          <div className="sm:col-span-2 lg:col-span-6"><PlannedBreaksEditor breaks={slot.plannedBreaks ?? []} startMinute={slot.startMinute} endDayOffset={slot.endDayOffset} onChange={(plannedBreaks) => setSlot(index, { plannedBreaks, breakMinutes: plannedBreaks.reduce((sum, pause) => sum + pause.durationMinutes, 0) })} /></div>
        </fieldset>)}
        {settings.slots.length < 8 && <Button type="button" variant="secondary" onClick={() => setSettings({ ...settings, slots: [...settings.slots, { code: `S${settings.slots.length + 1}`, label: 'Nouveau créneau', startMinute: 540, endMinute: 720, endDayOffset: 0, breakMinutes: 0 }] })}>Ajouter un créneau</Button>}
      </Card>
      {settings.mode === 'CYCLE' && <Card className="space-y-5"><SectionHeading title="Cycle répété et repos" caption="Composer la séquence" icon={Repeat2} />
        <div className="grid gap-3 sm:grid-cols-2"><label className="grid gap-1 text-sm">Date de référence du jour 1<input className={field} type="date" value={settings.cycle.anchorDate} onChange={(event) => setSettings({ ...settings, cycle: { ...settings.cycle, anchorDate: event.target.value } })} required /></label>
          <label className="grid gap-1 text-sm">Longueur du cycle (jours)<input className={field} type="number" min={1} max={84} value={settings.cycle.days.length} onChange={(event) => { const length = Math.max(1, Math.min(84, Number(event.target.value))); setSettings({ ...settings, cycle: { ...settings.cycle, days: Array.from({ length }, (_, i) => settings.cycle.days[i] ?? null) } }); }} /></label></div>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-7">{settings.cycle.days.map((value, index) => <label key={index} className={`grid min-w-0 gap-2 rounded-control border p-2.5 text-xs ${value ? 'border-primary/20 bg-primary-soft/20' : 'border-line bg-sunken/50'}`}>Jour {index + 1}<select className={field} value={value ?? ''} onChange={(event) => setSettings({ ...settings, cycle: { ...settings.cycle, days: settings.cycle.days.map((day, i) => i === index ? event.target.value || null : day) } })}><option value="">Repos</option>{settings.slots.map((slot) => <option key={slot.code} value={slot.code}>{slot.label}</option>)}</select></label>)}</div>
        <p className="text-xs text-muted">Le décalage de chaque personne décale sa position dans ce même cycle. Les repos sont les jours vides, y compris le week-end si vous les indiquez ainsi.</p>
      </Card>}
      <AdvancedPlanningSettings settings={settings} effectiveFrom={effectiveFrom} onChange={setSettings} />
      <RotationPreview settings={settings} startDate={effectiveFrom} />
      <Card id="organisation-besoins" className="scroll-mt-24 space-y-5"><SectionHeading title="Postes, compétences et couverture" caption="03 · Préciser les besoins" icon={ShieldCheck} />
        {missingMinimums.length > 0 && <Alert level="info">Renseignez les minima à définir : {missingMinimums.join(', ')}. Saisissez 0 si aucun minimum n’est requis.</Alert>}
        {settings.positions.map((position, index) => <fieldset key={position.code} className="space-y-4 rounded-control border border-line bg-sunken/25 p-4"><legend className="px-2 text-xs font-semibold text-primary-ink">Poste {position.code}</legend>
          <label className="grid gap-1 text-sm">Nom du poste<input className={field} value={position.label} maxLength={60} required onChange={(event) => setPosition(index, { label: event.target.value })} /></label>
          <div className="grid gap-3 sm:grid-cols-3">{settings.slots.map((slot) => <label key={slot.code} className="grid gap-1 text-sm">Minimum · {slot.label}<input className={field} type="number" min={0} max={200} required value={position.minimumBySlot[slot.code] ?? ''} onChange={(event) => { const next = { ...position.minimumBySlot }; if (event.target.value === '') delete next[slot.code]; else next[slot.code] = Number(event.target.value); setPosition(index, { minimumBySlot: next }); }} /></label>)}</div>
          <fieldset className="space-y-2"><legend className="text-sm font-medium">Compétences requises</legend>{data.skills.length ? <div className="flex flex-wrap gap-x-5 gap-y-2">{data.skills.map((skill) => <label key={skill.id} className="inline-flex items-center gap-2 text-sm"><input type="checkbox" checked={position.skillIds.includes(skill.id)} onChange={(event) => setPosition(index, { skillIds: event.target.checked ? [...position.skillIds, skill.id] : position.skillIds.filter((id) => id !== skill.id) })} />{skill.name}</label>)}</div> : <p className="text-xs text-muted">Aucune compétence active définie dans l’organisation.</p>}</fieldset>
        </fieldset>)}
        {settings.positions.length < 20 && <Button type="button" variant="secondary" onClick={() => setSettings({ ...settings, positions: [...settings.positions, { code: `P${settings.positions.length + 1}`, label: 'Nouveau poste', skillIds: [], minimumBySlot: {} }] })}>Ajouter un poste</Button>}
        <div className="grid gap-4 border-t border-line pt-5 sm:grid-cols-2"><label className="grid gap-1 text-sm">Sous-effectif confirmé<select className={field} value={settings.coverageMode} onChange={(event) => setSettings({ ...settings, coverageMode: event.target.value as 'WARN' | 'BLOCK' })}><option value="WARN">Avertir avant publication</option><option value="BLOCK">Bloquer la publication</option></select></label>
          <label className="inline-flex items-center gap-2 text-sm"><input type="checkbox" checked={settings.respectHolidays} onChange={(event) => setSettings({ ...settings, respectHolidays: event.target.checked })} />Respecter les jours fériés du site de chacun</label></div>
        <fieldset><legend className="mb-2 text-sm">Jours où la couverture est requise</legend><div className="flex flex-wrap gap-3">{['Lun', 'Mar', 'Mer', 'Jeu', 'Ven', 'Sam', 'Dim'].map((day, index) => <label key={day} className="inline-flex min-h-10 items-center gap-2 rounded-control border border-line bg-raised px-3 text-sm has-checked:border-primary/35 has-checked:bg-primary-soft has-checked:text-primary-ink"><input type="checkbox" checked={settings.coverageWeekdays.includes(index + 1)} onChange={(event) => setSettings({ ...settings, coverageWeekdays: event.target.checked ? [...settings.coverageWeekdays, index + 1].sort() : settings.coverageWeekdays.filter((value) => value !== index + 1) })} />{day}</label>)}</div></fieldset>
      </Card>
      <Card className="grid gap-4 sm:grid-cols-2" aria-label="Repères de durée du travail"><div className="sm:col-span-2"><SectionHeading title="Repères de repos et de durée du travail" icon={CalendarClock} /></div><label className="grid gap-1 text-sm">Alerte si repos inférieur à (heures)<input className={field} type="number" min={0} max={48} step={0.5} value={settings.minRestMinutes / 60} onChange={(event) => setSettings({ ...settings, minRestMinutes: Number(event.target.value) * 60 })} /></label>
        <label className="grid gap-1 text-sm">Alerte de volume hebdomadaire (heures)<input className={field} type="number" min={1} max={168} step={0.5} value={settings.maxWeekMinutes / 60} onChange={(event) => setSettings({ ...settings, maxWeekMinutes: Number(event.target.value) * 60 })} /></label>
        <label className="grid gap-1 text-sm">Moyenne maximale sur douze semaines (heures par semaine)<input className={field} type="number" min={0} max={168} step={0.5} value={(settings.maxAverageWeekMinutes ?? reference.maxAverageWeekMinutes) / 60} onChange={(event) => setSettings({ ...settings, maxAverageWeekMinutes: minutesField(event.target.value) })} /></label>
        <label className="grid gap-1 text-sm">Alerte si une journée dépasse (heures)<input className={field} type="number" min={0} max={24} step={0.5} value={(settings.maxDayMinutes ?? reference.maxDayMinutes) / 60} onChange={(event) => setSettings({ ...settings, maxDayMinutes: minutesField(event.target.value) })} /></label>
        <label className="grid gap-1 text-sm">Alerte au-delà de jours travaillés d’affilée<input className={field} type="number" min={0} max={31} step={1} value={settings.maxConsecutiveDays ?? reference.maxConsecutiveDays} onChange={(event) => setSettings({ ...settings, maxConsecutiveDays: Math.round(Number(event.target.value)) })} /></label>
        <label className="grid gap-1 text-sm">Repos hebdomadaire continu minimal (heures)<input className={field} type="number" min={0} max={168} step={0.5} value={(settings.minWeeklyRestMinutes ?? reference.minWeeklyRestMinutes) / 60} onChange={(event) => setSettings({ ...settings, minWeeklyRestMinutes: minutesField(event.target.value) })} /></label>
        <div className="grid gap-4 sm:grid-cols-2"><label className="grid gap-1 text-sm">Pause minimale (minutes consécutives)<input className={field} type="number" min={0} max={240} step={1} value={settings.minBreakMinutes ?? reference.minBreakMinutes} onChange={(event) => setSettings({ ...settings, minBreakMinutes: Math.round(Number(event.target.value)) })} /></label>
          <label className="grid gap-1 text-sm">Pause due dès (heures de travail)<input className={field} type="number" min={1} max={24} step={0.5} value={(settings.breakAfterMinutes ?? reference.breakAfterMinutes) / 60} onChange={(event) => setSettings({ ...settings, breakAfterMinutes: minutesField(event.target.value) })} /></label></div>
        <label className="grid gap-1 text-sm">Délai de prévenance d’un service publié (jours)<input className={field} type="number" min={0} max={60} step={1} value={settings.changeNoticeDays ?? reference.changeNoticeDays} onChange={(event) => setSettings({ ...settings, changeNoticeDays: Math.round(Number(event.target.value)) })} /></label>
        <p className="self-end text-xs text-muted">Publier un service pour la première fois, ou modifier un service publié, moins de ce délai avant son début demande un motif conservé dans l’audit, à la publication comme lors d’un remplacement. Un échange accepté par les deux personnes n’est pas concerné.</p>
        <p className="text-xs text-muted sm:col-span-2">Valeurs proposées : les repères du Code du travail (11 h de repos quotidien, 48 h par semaine, 44 h en moyenne sur douze semaines, 10 h par jour, 6 jours d’affilée, 35 h de repos hebdomadaire, 20 minutes de pause dès 6 h de travail, 7 jours de prévenance). Un accord collectif peut prévoir d’autres valeurs ; ces repères aident à préparer le planning et ne remplacent pas une vérification juridique. Ils avertissent sauf choix contraire dans les règles de publication ; 0 désactive un repère de durée, de jours, de repos hebdomadaire, de pause ou de prévenance.</p>
        <p className="text-xs text-muted sm:col-span-2">La durée et le repos utilisent les instants réels, y compris lors des changements d’heure. Les volumes quotidien et hebdomadaire rattachent une nuit à son jour de début. La moyenne sur douze semaines civiles consécutives répartit les heures de nuit et les pauses entre les semaines réellement touchées ; elle porte uniquement sur les services connus, sans présumer du travail dans les périodes non renseignées. Chaque semaine civile, du lundi 0 h au dimanche 24 h, doit contenir le repos hebdomadaire : il peut déborder sur une semaine voisine si au moins 24 heures (tout le repos s’il est réglé plus court) tombent dans la semaine. Les horaires publiés pilotent la disponibilité et le pointage ; le décompte des congés conserve la convention en jours déjà configurée.</p>
        {workingTimeNotices.length > 0 && <div className="space-y-2 sm:col-span-2">{workingTimeNotices.map((notice) => <Alert key={notice} level="warning">{notice}</Alert>)}</div>}
      </Card>
      <div className="flex flex-col gap-3 rounded-card border border-primary/20 bg-primary-soft/25 p-4 sm:flex-row sm:items-center sm:justify-between"><div className="space-y-2"><p className="text-sm text-muted">Enregistrez les réglages avant de préparer les affectations et le brouillon.</p>{revisionWarning?.key === JSON.stringify([effectiveFrom, settings]) && <Alert level="warning"><p>{revisionWarning.message}</p><label className="mt-2 flex items-center gap-2 text-sm"><input type="checkbox" checked={revisionConfirmed} onChange={(event) => setRevisionConfirmed(event.target.checked)} />Je confirme ; enregistrer cette révision</label></Alert>}</div><Button className="h-auto min-h-11 shrink-0 py-2" loading={pending} disabled={missingMinimums.length > 0}><Check className="h-4 w-4" aria-hidden />Enregistrer une révision datée</Button></div>
    </form>
    {data.configVersion > 0 && <Card id="organisation-affectations" className="scroll-mt-24 space-y-5" aria-label="Affectations datées"><SectionHeading title="Affectations datées aux postes et cycles" caption="04 · Répartir les personnes" icon={Users} />
      <p className="text-sm text-muted">Cette affectation utilise les révisions déjà enregistrées, à sa date de début. Enregistrez les changements du formulaire ci-dessus avant de les utiliser ici. En bureau, une personne sans affectation utilise le premier poste ; en cycle, chaque personne doit être affectée sur la période.</p>
      {settingsDirty && <Alert level="info">Enregistrez les horaires modifiés avant d’ajouter ou de terminer une affectation. Votre saisie est conservée.</Alert>}
      <fieldset disabled={!planningEnabled || pending || settingsDirty} aria-label="Modifier les affectations datées" className="min-w-0 space-y-4">
      <form method="post" className="space-y-4" onSubmit={(event) => { event.preventDefault(); if (!planningEnabled || settingsDirty || !assignmentSettings || endingDatesDirty && !confirmDiscardChanges()) return; run(() => saveCycleAssignmentAction(data.team.id, { userId: assignment.userId, startDate: assignment.startDate, endDate: assignment.endDate || null, offset: assignmentOffset, cycleCode: chosenCycleCode, positionCode: assignmentPosition }), 'Affectation enregistrée.'); }}>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          <label className="grid gap-1 text-sm">Collaborateur<select className={field} value={assignment.userId} onChange={(event) => setAssignment({ ...assignment, userId: event.target.value })}>{data.members.map((member) => <option key={member.id} value={member.id}>{member.name}</option>)}</select></label>
          <label className="grid gap-1 text-sm">Début d’affectation<input type="date" className={field} min={tomorrow} value={assignment.startDate} required onChange={(event) => setAssignment({ ...assignment, startDate: event.target.value })} /></label>
          <label className="grid gap-1 text-sm">Fin (facultative)<input type="date" className={field} min={assignment.startDate} value={assignment.endDate} onChange={(event) => setAssignment({ ...assignment, endDate: event.target.value })} /></label>
          {assignmentSettings && <label className="grid gap-1 text-sm">Poste<select className={field} value={assignmentPosition} onChange={(event) => setAssignment({ ...assignment, positionCode: event.target.value })}>{assignmentSettings.positions.map((position) => <option key={position.code} value={position.code}>{position.label}</option>)}</select></label>}
          {assignmentSettings?.mode === 'CYCLE' && <label className="grid gap-1 text-sm">Cycle de la personne<select className={field} value={chosenCycleCode ?? ''} onChange={(event) => setAssignment({ ...assignment, cycleCode: event.target.value, cycleDay: 1 })}><option value="">Cycle initial</option>{assignmentSettings.namedCycles?.map((cycle) => <option key={cycle.code} value={cycle.code}>{cycle.label}</option>)}</select></label>}
          {assignmentSettings?.mode === 'CYCLE' && <label className="grid gap-1 text-sm sm:col-span-2">Jour du cycle au début de l’affectation<select className={field} value={assignmentDay} onChange={(event) => setAssignment({ ...assignment, cycleDay: Number(event.target.value) })}>{selectedCycle!.days.map((slotCode, index) => <option key={index} value={index + 1}>Jour {index + 1} · {assignmentSettings.slots.find((slot) => slot.code === slotCode)?.label ?? 'Repos'}</option>)}</select></label>}
        </div>
        {assignmentSettings ? <>
          {assignmentSettings.mode === 'CYCLE' && <p className="text-sm text-muted">Le {formatMediumFr(assignment.startDate)}, la personne commence au jour {assignmentDay} du cycle. Le décalage correspondant ({assignmentOffset} jours) est calculé par rapport au {formatMediumFr(selectedCycle!.anchorDate)}.</p>}
          <RotationPreview title="Aperçu de l’affectation" settings={assignmentSettings} startDate={assignment.startDate} endDate={assignment.endDate || undefined} offset={assignmentOffset} cycleCode={chosenCycleCode} positionCode={assignmentPosition} revisions={data.revisions} />
        </> : <Alert level="info">Aucune révision enregistrée ne s’applique à cette date. Choisissez une date couverte par l’historique des paramètres.</Alert>}
        <Button loading={pending} disabled={!planningEnabled || !assignment.userId || !assignmentSettings}>Ajouter l’affectation</Button>
      </form>
      <ul className="divide-y divide-line">{data.assignments.map((item) => <li key={item.id} className="flex flex-wrap items-center justify-between gap-3 py-3 text-sm"><span>{data.members.find((member) => member.id === item.userId)?.name ?? 'Ancien membre'} · {data.settings.positions.find((position) => position.code === item.positionCode)?.label ?? item.positionCode} · {(() => { try { const saved = planningSettingsAt(data.revisions, item.startDate); return saved.mode === 'CYCLE' ? `jour ${cycleDayAt(saved, item.startDate, item.offset, item.cycleCode)} au début du cycle` : 'rythme bureau'; } catch { return `décalage ${item.offset}`; } })()} · {formatMediumFr(item.startDate)} → {item.endDate ? formatMediumFr(item.endDate) : 'sans fin'}</span>
        <form method="post" className="flex flex-wrap gap-2" onSubmit={(event) => { event.preventDefault(); if (!planningEnabled || settingsDirty || (assignmentDirty || Object.entries(endingDates).some(([id, value]) => id !== item.id && !!value)) && !confirmDiscardChanges()) return; const form = new FormData(event.currentTarget); run(() => saveCycleAssignmentAction(data.team.id, { id: item.id, expectedVersion: item.version, userId: item.userId, startDate: item.startDate, endDate: String(form.get('fin')), offset: item.offset, cycleCode: item.cycleCode, positionCode: item.positionCode }), 'Fin d’affectation enregistrée.'); }}><input aria-label={`Fin de l’affectation de ${data.members.find((member) => member.id === item.userId)?.name ?? item.userId}`} name="fin" type="date" value={endingDates[item.id] ?? ''} onChange={(event) => setEndingDates({ ...endingDates, [item.id]: event.target.value })} min={item.startDate > tomorrow ? item.startDate : tomorrow} className={field} required /><Button variant="secondary" size="sm" loading={pending}>Terminer</Button></form>
      </li>)}</ul>
      </fieldset>
    </Card>}
    {data.configVersion > 0 && <Card className="space-y-4 border-primary/25 bg-primary-soft/10"><SectionHeading title={planningEnabled ? "Vérifier le planning réel avant publication" : "Consulter le planning enregistré"} caption="Étape suivante" icon={ArrowRight} /><p className="text-sm text-muted">Les aperçus ci-dessus sont indicatifs. Le brouillon utilise les révisions et affectations enregistrées ; sa simulation vérifie les personnes, les absences, les compétences, les repos et la couverture.</p><Link href={`/planning-equipe?equipe=${encodeURIComponent(data.team.id)}&debut=${previewStart}&fin=${addDays(previewStart, 13)}`} className="inline-flex min-h-11 items-center gap-2 rounded-control border border-primary/25 bg-raised px-4 py-2 text-sm font-medium text-primary-ink">{planningEnabled ? "Préparer un brouillon pour cette période" : "Consulter cette période"}<ArrowRight className="h-4 w-4 shrink-0" aria-hidden /></Link></Card>}
    {data.revisions.length > 0 && <Card className="space-y-4"><SectionHeading title="Historique des paramètres" icon={History} /><ul className="space-y-2 text-sm">{data.revisions.map((revision) => <li key={revision.version}>Version {revision.version} · {revision.settings.mode === 'OFFICE' ? 'Bureau' : 'Cycle'} · applicable le {formatMediumFr(revision.effectiveFrom)}</li>)}</ul></Card>}
  </fieldset>;
}
