'use client';
import { useEffect, useId, useState, useSyncExternalStore, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { BookOpenCheck, Check, FilePenLine, Send } from 'lucide-react';
import { Alert, Button, Card, EmptyState, Pill } from '@/components/ui';
import type { getShiftHandoverWorkspace } from '@/server/services/shift-handovers';
import type { ShiftHandoverContent } from '@/server/domain/shift-handovers';
import { publishHandoverAction, readHandoverAction, saveHandoverAction, withdrawHandoverAction } from './actions';
import { useUnsavedChanges } from '@/lib/use-unsaved-changes';
import { formatInstant } from '@/lib/format-instant';

type Workspace = Awaited<ReturnType<typeof getShiftHandoverWorkspace>>;
type Note = Workspace['notes'][number];
type Revision = Note['revisions'][number];
const field = 'w-full min-w-0 rounded-control border border-line bg-raised px-3 py-2 text-sm';
const empty: ShiftHandoverContent = { title: '', instructions: '', incidents: '', followUp: '' };
const subscribeToHydration = () => () => undefined;
const sections = [{ key: 'instructions', label: 'Consignes', placeholder: 'Ce que le service suivant doit savoir.' }, { key: 'incidents', label: 'Incidents', placeholder: 'Ce qui s’est passé et les mesures déjà prises.' }, { key: 'followUp', label: 'Actions à reprendre', placeholder: 'Ce qui reste à faire, par qui et pour quand.' }] as const;
// Constat U5 : dans le fuseau de la personne, identique côté serveur et navigateur.
const textDate = (value: string, timeZone: string) => formatInstant(value, timeZone);

function HandoverEditor({ data, note, onSaved, onDirty }: { data: Workspace; note?: Note; onSaved: () => void; onDirty: (dirty: boolean) => void }) {
  const fieldId = useId();
  const [content, setContent] = useState(note?.draft ?? empty);
  const [slotCode, setSlotCode] = useState(note?.slotCode ?? '');
  const [pending, transition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [baseline, setBaseline] = useState(JSON.stringify({ content: note?.draft ?? empty, slotCode: note?.slotCode ?? '' }));
  const dirty = JSON.stringify({ content, slotCode }) !== baseline;
  useEffect(() => { onDirty(dirty); }, [dirty, onDirty]);
  const router = useRouter();
  const slots = note?.slotCode && !data.slots.some((slot) => slot.code === note.slotCode) ? [...data.slots, { code: note.slotCode, label: note.slotLabel ?? note.slotCode }] : data.slots;
  return <form method="post" aria-label={note ? 'Modifier la relève' : 'Nouvelle relève'} className="space-y-4" onSubmit={(event) => {
    event.preventDefault();
    transition(async () => {
      setError(null);
      try {
        const result = await saveHandoverAction(data.team.id, { id: note?.id, expectedVersion: note?.version, workDate: data.date, slotCode: slotCode || null, content });
        if (!result.ok) { setError(result.error); return; }
        setBaseline(JSON.stringify({ content, slotCode })); onDirty(false); onSaved(); router.refresh();
      } catch { setError('La réponse n’a pas été confirmée. Vérifiez la liste avant de refaire cette création. Votre texte reste dans le formulaire.'); }
    });
  }}>
    <fieldset disabled={pending} className="space-y-4">
      <div className="grid gap-1 text-sm font-medium"><label htmlFor={`${fieldId}-slot`}>Service concerné</label><select id={`${fieldId}-slot`} className={field} value={slotCode} onChange={(event) => setSlotCode(event.target.value)}><option value="">Journée entière</option>{slots.map((slot) => <option key={slot.code} value={slot.code}>{slot.label}</option>)}</select></div>
      <div className="grid gap-1 text-sm font-medium"><label htmlFor={`${fieldId}-title`}>Titre</label><input id={`${fieldId}-title`} className={field} required maxLength={160} value={content.title} onChange={(event) => setContent({ ...content, title: event.target.value })} /></div>
      {sections.map((section) => <div key={section.key} className="grid gap-1 text-sm font-medium"><label htmlFor={`${fieldId}-${section.key}`}>{section.label}</label><textarea id={`${fieldId}-${section.key}`} className={`${field} min-h-28 resize-y`} maxLength={8000} placeholder={section.placeholder} value={content[section.key]} onChange={(event) => setContent({ ...content, [section.key]: event.target.value })} /></div>)}
      {error && <Alert level="danger">{error}</Alert>}
      <p className="text-xs text-muted">Enregistrer conserve un brouillon. La publication transmet ensuite la version relue aux personnes autorisées. Évitez les informations personnelles sans utilité pour le service.</p>
      <Button loading={pending} type="submit"><FilePenLine className="h-4 w-4" aria-hidden />Enregistrer le brouillon</Button>
    </fieldset>
  </form>;
}

function PublishedRevision({ revision, current, canManage, timeZone }: { revision: Revision; current: boolean; canManage: boolean; timeZone: string }) {
  const [acknowledged, setAcknowledged] = useState(false);
  const [pending, transition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const router = useRouter();
  return <section aria-label={`Version publiée ${revision.version}`} className="space-y-4">
    <div className="flex flex-wrap items-center justify-between gap-2"><h3 className="text-lg font-semibold break-words">{revision.title}</h3><Pill tone="info">Version {revision.version}</Pill></div>
    <p className="text-xs text-muted">{revision.slotLabel ?? 'Journée entière'} · publiée le {textDate(revision.publishedAt, timeZone)}</p>
    {revision.withdrawnAt && <Alert level="warning">Version retirée le {textDate(revision.withdrawnAt, timeZone)} : elle n’est plus affichée à l’équipe.</Alert>}
    {sections.map((section) => revision[section.key] && <div key={section.key} className="space-y-1"><h4 className="text-xs font-semibold uppercase tracking-wide text-muted">{section.label}</h4><p className="whitespace-pre-wrap break-words text-sm leading-relaxed">{revision[section.key]}</p></div>)}
    {revision.withdrawnAt ? null : revision.readAt ? <p role="status" className="flex items-center gap-2 text-sm text-success"><BookOpenCheck className="h-4 w-4" aria-hidden />Lecture de cette version confirmée le {textDate(revision.readAt, timeZone)}.</p> : current && <div className="space-y-3 border-t border-line pt-4">
      <label className="flex items-start gap-2 text-sm"><input className="mt-1" type="checkbox" checked={acknowledged} disabled={pending} onChange={(event) => setAcknowledged(event.target.checked)} />J’ai pris connaissance de cette version et de ses actions à reprendre.</label>
      <Button variant="secondary" disabled={!acknowledged} loading={pending} onClick={() => transition(async () => {
        setError(null);
        try { const result = await readHandoverAction(revision.id, revision.digest); if (!result.ok) setError(result.error); else router.refresh(); }
        catch { setError('La lecture n’a pas pu être confirmée. Vous pouvez réessayer pour cette même version.'); }
      })}><Check className="h-4 w-4" aria-hidden />Confirmer ma lecture de la version {revision.version}</Button>
    </div>}
    {error && <Alert level="danger">{error}</Alert>}
    {canManage && !revision.withdrawnAt && <Button variant="ghost" size="sm" loading={pending} onClick={() => {
      if (!window.confirm(`Retirer la version ${revision.version} ? Elle ne sera plus affichée à l’équipe ; le retrait est journalisé.`)) return;
      transition(async () => {
        setError(null);
        try { const result = await withdrawHandoverAction(revision.id); if (!result.ok) setError(result.error); else router.refresh(); }
        catch { setError('Le retrait n’a pas pu être confirmé. Actualisez pour vérifier avant de réessayer.'); }
      });
    }}>Retirer cette version</Button>}
    {canManage && <details className="rounded-control border border-line px-3 py-2 text-sm"><summary className="cursor-pointer font-medium">{revision.readers.length} lecture{revision.readers.length > 1 ? 's' : ''} confirmée{revision.readers.length > 1 ? 's' : ''}</summary>{revision.readers.length ? <ul className="mt-2 space-y-1 text-xs text-muted">{revision.readers.map((reader, index) => <li key={index}>{reader.name} · {textDate(reader.readAt, timeZone)}</li>)}</ul> : <p className="mt-2 text-xs text-muted">La simple ouverture de la relève ne confirme aucune lecture.</p>}</details>}
  </section>;
}

export function HandoverBoard({ data }: { data: Workspace }) {
  const ready = useSyncExternalStore(subscribeToHydration, () => true, () => false);
  const [creating, setCreating] = useState(false);
  const [pending, transition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [dirtyEditors, setDirtyEditors] = useState<Record<string, boolean>>({});
  const { confirmDiscardChanges } = useUnsavedChanges(Object.values(dirtyEditors).some(Boolean));
  const router = useRouter();
  return <fieldset disabled={!ready} className="min-w-0 space-y-5">
    {!data.enabled && <Alert level="info">Le cahier de relève est désactivé. Les publications et confirmations déjà enregistrées restent accessibles. {data.canManage && <Link className="underline" href={`/admin/fonctionnalites?teamId=${data.team.id}`}>Configurer cette équipe</Link>}</Alert>}
    {data.canManage && data.enabled && <Card className="space-y-4 border-primary/25"><div className="flex flex-wrap items-center justify-between gap-3"><div><h2 className="font-semibold">Préparer la transmission</h2><p className="mt-1 text-sm text-muted">{data.team.name} · journée du {data.date.split('-').reverse().join('/')}</p></div><Button variant="secondary" onClick={() => { if (creating && dirtyEditors.new && !confirmDiscardChanges()) return; setCreating(!creating); if (creating) setDirtyEditors((current) => ({ ...current, new: false })); }}>{creating ? 'Fermer le formulaire' : 'Nouvelle relève'}</Button></div>{creating && <HandoverEditor data={data} onSaved={() => setCreating(false)} onDirty={(dirty) => setDirtyEditors((current) => current.new === dirty ? current : { ...current, new: dirty })} />}</Card>}
    {error && <Alert level="danger">{error}</Alert>}
    {!data.notes.length && <Card><EmptyState title="Aucune relève pour cette journée" description={data.canManage && data.enabled ? 'Préparez vos consignes puis publiez-les pour le prochain service.' : 'Les relèves publiées pour cette journée apparaîtront ici.'} /></Card>}
    {data.notes.map((note) => <Card key={note.id} id={`releve-${note.id}`} className="space-y-5 scroll-mt-24">
      {note.revisions[0] ? <PublishedRevision key={note.revisions[0].id} revision={note.revisions[0]} current canManage={data.canManage} timeZone={data.timeZone} /> : <div><Pill tone="warning">Brouillon non publié</Pill><h2 className="mt-2 font-semibold">{note.draft?.title}</h2></div>}
      {data.canManage && data.enabled && <details className="rounded-control border border-line p-4" open={note.unpublished}>
        <summary className="cursor-pointer font-medium">{note.unpublished ? `Brouillon version ${note.version} à vérifier` : 'Préparer une nouvelle version'}</summary>
        <div className="mt-4 space-y-4"><HandoverEditor key={`${note.id}:${note.version}`} data={data} note={note} onSaved={() => {}} onDirty={(dirty) => setDirtyEditors((current) => current[note.id] === dirty ? current : { ...current, [note.id]: dirty })} />
          {note.unpublished && <div className="space-y-3 border-t border-line pt-4"><section className="rounded-control bg-sunken p-4 space-y-3" aria-label={`Texte à publier version ${note.version}`}><p className="text-xs font-semibold text-muted">Version enregistrée à publier · {note.slotLabel ?? 'Journée entière'}</p><h3 className="font-semibold">{note.draft?.title}</h3>{sections.map((section) => note.draft?.[section.key] && <div key={section.key}><h4 className="text-xs font-semibold text-muted">{section.label}</h4><p className="whitespace-pre-wrap break-words text-sm">{note.draft[section.key]}</p></div>)}</section><p className="text-sm text-muted">{dirtyEditors[note.id] ? 'Enregistrez vos dernières modifications avant de publier.' : 'La publication transmet cette version enregistrée. Elle restera consultable même après une nouvelle publication.'}</p><Button disabled={dirtyEditors[note.id]} loading={pending} onClick={() => transition(async () => {
            setError(null);
            try { const result = await publishHandoverAction(note.id, note.version); if (!result.ok) setError(result.error); else router.refresh(); }
            catch { setError('La publication n’a pas pu être confirmée. Actualisez pour vérifier avant de réessayer.'); }
          })}><Send className="h-4 w-4" aria-hidden />Publier la version {note.version}</Button></div>}
        </div>
      </details>}
      {note.revisions.length > 1 && <details className="border-t border-line pt-4"><summary className="cursor-pointer text-sm font-medium">Versions précédentes ({note.revisions.length - 1})</summary><div className="mt-4 space-y-6">{note.revisions.slice(1).map((revision) => <PublishedRevision key={revision.id} revision={revision} current={false} canManage={data.canManage} timeZone={data.timeZone} />)}</div></details>}
    </Card>)}
  </fieldset>;
}
