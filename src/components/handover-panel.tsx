'use client';

import { useState, useTransition } from 'react';
import Link from 'next/link';
import { Alert, Button, Card } from '@/components/ui';
import { HandoverState } from '@/components/handover-state';
import type { HandoverPanelData } from '@/server/services/handover';
import { requestHandoverAction, updateRequestHandoverAction } from '@/app/(app)/relais/actions';

export function HandoverPanel({ data }: { data: HandoverPanelData }) {
  const [editing, setEditing] = useState(false);
  const [backup, setBackup] = useState(data.backupUserId ?? '');
  const [note, setNote] = useState(data.handoverNote ?? '');
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();

  function run(action: () => Promise<{ ok: boolean; error?: string }>) {
    setError(null);
    start(async () => {
      try {
        const result = await action();
        if (!result.ok) setError(result.error ?? 'La passation n’a pas pu être enregistrée.');
        else setEditing(false);
      } catch {
        setError('La connexion a été interrompue. Actualisez la page pour vérifier la passation avant de réessayer.');
      }
    });
  }

  return (
    <Card className="space-y-4" aria-label="Relais et passation">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-base font-semibold">Relais et passation</h2>
        <HandoverState status={data.status} />
      </div>
      {error && <Alert level="danger">{error}</Alert>}
      {editing ? (
        <form className="space-y-4" onSubmit={(event) => {
          event.preventDefault();
          run(() => updateRequestHandoverAction({ id: data.requestId, version: data.requestVersion,
            backupUserId: backup || null, handoverNote: note.trim() || null }));
        }}>
          <label className="block space-y-1.5 text-sm">
            <span className="font-medium">Personne de relais</span>
            <select value={backup} onChange={(event) => setBackup(event.target.value)} disabled={pending}
              className="h-10 w-full rounded-control border border-line bg-raised px-3">
              <option value="">Aucune personne choisie</option>
              {data.backupUserId && !data.options.some((option) => option.id === data.backupUserId)
                && <option value={data.backupUserId} disabled>{data.backupName ?? 'Ancien relais'} — indisponible</option>}
              {data.options.map((option) => <option key={option.id} value={option.id}>{option.name}</option>)}
            </select>
          </label>
          <label className="block space-y-1.5 text-sm">
            <span className="font-medium">Note de passation partagée avec le relais</span>
            <textarea value={note} onChange={(event) => setNote(event.target.value)} maxLength={2000} rows={5} disabled={pending}
              placeholder="Dossiers à suivre, contacts utiles, consignes…"
              className="w-full resize-y rounded-control border border-line bg-raised px-3 py-2" />
            <span className="block text-xs text-muted">{note.length}/2 000 caractères. Cette note sera partagée lors de la sollicitation.</span>
          </label>
          <p className="text-sm text-muted">Toute modification retire la confirmation précédente. Vous pourrez ensuite demander un nouvel accord.</p>
          <div className="flex flex-wrap gap-2">
            <Button type="submit" loading={pending} disabled={note.length > 2000}>Enregistrer la passation</Button>
            <Button type="button" variant="ghost" disabled={pending} onClick={() => setEditing(false)}>Annuler</Button>
          </div>
        </form>
      ) : (
        <>
          <p className="text-sm"><span className="text-muted">Personne choisie : </span>{data.backupName ?? 'Aucune personne choisie'}</p>
          {data.handoverNote && <div className="rounded-control bg-sunken/60 p-3.5 text-sm">
            <p className="mb-1 text-xs font-medium text-muted">Note de passation à partager</p>
            <p className="whitespace-pre-line">{data.handoverNote}</p>
          </div>}
          {data.status === 'NOT_REQUESTED' && <p className="text-sm text-muted">Choisir une personne ne vaut pas accord. Elle doit recevoir une sollicitation et confirmer elle-même.</p>}
          {data.status === 'REQUESTED' && <p className="text-sm text-muted">La personne choisie a reçu une notification dans Tempo et peut accepter ou décliner ce relais.</p>}
          {data.status === 'ACCEPTED' && <p className="text-sm text-muted">L’accord concerne les dates et la note partagées. Il ne remplace pas la prévalidation du congé.</p>}
          {data.status === 'DECLINED' && <p className="text-sm text-muted">Prévoyez un autre relais ou adaptez la note avant de solliciter un nouvel accord.</p>}
          {data.status === 'INVALIDATED' && <p className="text-sm text-muted">La demande ou la passation a changé. L’ancien accord ne s’applique plus.</p>}
          {data.canManage && <div className="flex flex-wrap gap-2">
            <Button variant="secondary" disabled={pending} onClick={() => setEditing(true)}>Préparer la passation</Button>
            {data.canSolicit && <Button loading={pending} onClick={() => run(() => requestHandoverAction({ id: data.requestId, version: data.requestVersion }))}>
              Demander la confirmation
            </Button>}
          </div>}
          {data.canSolicit && <p className="text-xs text-muted">En demandant la confirmation, vous partagez ces dates et cette note avec la personne choisie.</p>}
        </>
      )}
      <Link href="/relais" className="inline-flex text-sm font-medium text-primary-ink hover:underline">Voir les relais qui me sont demandés</Link>
    </Card>
  );
}
