'use client';
import { useState, useSyncExternalStore, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { Alert, Button, Card, EmptyState, Pill } from '@/components/ui';
import { addDays, formatMediumFr } from '@/lib/dates';
import { parseSkillValidity, skillRenewalDeadline, skillValidOn, type SkillValidityPeriod } from '@/server/domain/skills-validity';
import { useUnsavedChanges } from '@/lib/use-unsaved-changes';
import { saveSkillValidityAction } from './actions';
import { formatInstant } from '@/lib/format-instant';

export interface QualificationRow {
  userId: string; skillId: string; name: string; skillName: string; active: boolean; version: number;
  validity: SkillValidityPeriod[] | null;
  history: { version: number; validity: SkillValidityPeriod[] | null; changedAt: string; changedBy: string }[];
}
const field = 'min-h-11 w-full min-w-0 rounded-control border border-line bg-raised px-3 text-sm';
const subscribeToHydration = () => () => undefined;
const periodLabel = (period: SkillValidityPeriod) => `${period.startsOn ? formatMediumFr(period.startsOn) : 'Sans début limité'} → ${period.endsOn ? formatMediumFr(period.endsOn) : 'Sans échéance'}`;
function ValidityEditor({ row, today, timeZone }: { row: QualificationRow; today: string; timeZone: string }) {
  const [validity, setValidity] = useState(row.validity);
  const [baseline, setBaseline] = useState(JSON.stringify(row.validity));
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState(false);
  const [pending, transition] = useTransition();
  const router = useRouter();
  const dirty = baseline !== JSON.stringify(validity);
  useUnsavedChanges(dirty);
  return <div className="mt-4 space-y-4">
    <form method="post" className="space-y-4" aria-label={`Validité de ${row.skillName} pour ${row.name}`} onSubmit={(event) => {
      event.preventDefault();
      transition(async () => {
        setError(null); setSuccess(false);
        try {
          parseSkillValidity(validity);
          const result = await saveSkillValidityAction({ userId: row.userId, skillId: row.skillId, expectedVersion: row.version, validity });
          if (!result.ok) { setError(result.error); return; }
          setBaseline(JSON.stringify(validity)); setSuccess(true); router.refresh();
        } catch (failure) { setError(failure instanceof Error && !failure.message.includes('fetch') ? failure.message : 'La réponse n’a pas été confirmée. Rechargez pour vérifier la qualification avant de recommencer.'); }
      });
    }}>
      <fieldset disabled={pending} className="space-y-3">
        <p className="text-sm text-muted">Les dates sont inclusives. Conservez les périodes passées et ajoutez chaque renouvellement. Une interruption entre deux périodes rend la compétence indisponible pendant cet intervalle.</p>
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={validity === null} onChange={(event) => setValidity(event.target.checked ? null : [{ startsOn: null, endsOn: null }])} />Qualification sans limite de date</label>
        {validity !== null && <>
          {validity.map((period, index) => <div key={index} className="grid gap-3 rounded-control border border-line p-3 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
            <label className="grid gap-1 text-sm">Début de validité<input className={field} type="date" value={period.startsOn ?? ''} onChange={(event) => setValidity(validity.map((value, i) => i === index ? { ...value, startsOn: event.target.value || null } : value))} /></label>
            <label className="grid gap-1 text-sm">Fin de validité<input className={field} type="date" value={period.endsOn ?? ''} onChange={(event) => setValidity(validity.map((value, i) => i === index ? { ...value, endsOn: event.target.value || null } : value))} /></label>
            <Button type="button" variant="ghost" onClick={() => setValidity(validity.filter((_, i) => i !== index))}>Retirer la période {index + 1}</Button>
          </div>)}
          {!validity.length && <Alert level="warning">Aucune période valable. L’historique des anciennes versions reste conservé.</Alert>}
          <Button type="button" variant="secondary" disabled={validity.length >= 50} onClick={() => setValidity([...validity, { startsOn: validity.at(-1)?.endsOn ? addDays(validity.at(-1)!.endsOn!, 1) : today, endsOn: null }])}>Ajouter un renouvellement</Button>
          <p className="text-xs text-muted">Une date laissée vide n’impose aucune limite de ce côté.</p>
        </>}
        {error && <Alert level="danger">{error}</Alert>}{success && <Alert level="success">Validité enregistrée.</Alert>}
        <Button type="submit" loading={pending} disabled={!dirty}>Enregistrer la validité</Button>
      </fieldset>
    </form>
    <details className="border-t border-line pt-3"><summary className="cursor-pointer text-sm font-medium">Historique des dates ({row.history.length} version{row.history.length > 1 ? 's' : ''})</summary><ul className="mt-3 space-y-3 text-xs text-muted">{row.history.map((revision) => <li key={revision.version}><p className="font-medium">Version {revision.version} · {formatInstant(revision.changedAt, timeZone)} · {revision.changedBy}</p><p>{revision.validity === null ? 'Sans limite de date' : revision.validity.length ? revision.validity.map(periodLabel).join(' ; ') : 'Aucune période valable'}</p></li>)}</ul>{!row.history.length && <p className="mt-2 text-xs text-muted">Attribution historique conservée. La première modification créera son historique de dates.</p>}</details>
  </div>;
}
export function SkillValidityManager({ rows, today, timeZone }: { rows: QualificationRow[]; today: string; timeZone: string }) {
  const ready = useSyncExternalStore(subscribeToHydration, () => true, () => false);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState('all');
  const normalized = (value: string) => value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLocaleLowerCase('fr-FR');
  const deadlineFor = (row: QualificationRow) => skillRenewalDeadline(row.validity, today);
  const soon = rows.filter((row) => { const deadline = deadlineFor(row); return row.active && deadline && deadline <= addDays(today, 30); });
  const inactive = rows.filter((row) => row.active && !skillValidOn(row.validity, today));
  const shown = rows.filter((row) => normalized(`${row.name} ${row.skillName}`).includes(normalized(query)) && (filter === 'all' || filter === 'soon' && soon.includes(row) || filter === 'inactive' && inactive.includes(row)));
  return <section className="space-y-4" aria-label="Validité et renouvellement des compétences"><fieldset disabled={!ready} className="min-w-0 space-y-4">
    <Card className="space-y-4 border-primary/25"><div><h2 className="text-lg font-semibold">Validité et renouvellements</h2><p className="mt-1 text-sm text-muted">{soon.length} échéance{soon.length > 1 ? 's' : ''} dans les 30 jours · {inactive.length} qualification{inactive.length > 1 ? 's' : ''} sans validité aujourd’hui. Les contrôles utilisent les dates de chaque service.</p></div>
      <div className="grid gap-3 sm:grid-cols-2"><label className="grid gap-1 text-sm">Rechercher une personne ou une compétence<input type="search" className={field} value={query} onChange={(event) => setQuery(event.target.value)} /></label><label className="grid gap-1 text-sm">Afficher<select className={field} value={filter} onChange={(event) => setFilter(event.target.value)}><option value="all">Toutes les qualifications</option><option value="soon">À renouveler dans les 30 jours</option><option value="inactive">Sans validité aujourd’hui</option></select></label></div>
    </Card>
    {shown.map((row) => { const deadline = deadlineFor(row); const valid = skillValidOn(row.validity, today); return <Card key={`${row.userId}:${row.skillId}`} id={`qualification-${row.userId}-${row.skillId}`} className="scroll-mt-24"><details><summary className="flex cursor-pointer flex-wrap items-center justify-between gap-3"><span><strong className="block text-sm">{row.name} · {row.skillName}</strong><span className="mt-1 block text-xs text-muted">Version {row.version}{!row.active && ' · compétence ou compte inactif'}</span></span><Pill tone={!valid ? 'warning' : deadline && deadline <= addDays(today, 30) ? 'warning' : 'success'}>{!valid ? 'Non valable aujourd’hui' : deadline ? `Valable jusqu’au ${formatMediumFr(deadline)}` : 'Valable sans échéance'}</Pill></summary><ValidityEditor key={`${row.userId}:${row.skillId}:${row.version}`} row={row} today={today} timeZone={timeZone} /></details></Card>; })}
    {!shown.length && <Card><EmptyState title="Aucune qualification correspondante" description={rows.length ? 'Modifiez les filtres pour retrouver une qualification.' : 'Ajoutez une compétence et ses détenteurs pour définir leurs dates de validité.'} /></Card>}
  </fieldset></section>;
}
