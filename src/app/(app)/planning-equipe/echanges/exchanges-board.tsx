'use client';

import { useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { Alert, Button, Card, Pill } from '@/components/ui';
import { formatMediumFr } from '@/lib/dates';
import type { getShiftExchangeDashboard, previewShiftReplacement, suggestPublishedShiftReplacements } from '@/server/services/shift-exchanges';
import { applyReplacementAction, previewReplacementAction, proposeSwapAction, respondSwapAction, suggestPublishedReplacementsAction } from './actions';

type Dashboard = Awaited<ReturnType<typeof getShiftExchangeDashboard>>;
type Preview = Awaited<ReturnType<typeof previewShiftReplacement>>;
type Shift = Dashboard['shifts'][number];
const time = (minute: number) => `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;
const hours = (minutes: number) => `${Math.floor(minutes / 60)} h${minutes % 60 ? ` ${String(minutes % 60).padStart(2, '0')}` : ''}`;
const shiftLabel = (shift: Pick<Shift, 'date' | 'startMinute' | 'endMinute' | 'endDayOffset'>) =>
  `${formatMediumFr(shift.date)} · ${time(shift.startMinute)}–${time(shift.endMinute)}${shift.endDayOffset ? ' (+1 jour)' : ''}`;
const labels = { PEER_PENDING: 'Accord du collègue attendu', MANAGER_PENDING: 'Validation du responsable attendue', APPROVED: 'Échange appliqué', DECLINED: 'Échange refusé', CANCELLED: 'Proposition annulée', STALE: 'Planning modifié — nouvelle proposition nécessaire' };
const field = 'mt-1 min-h-11 w-full min-w-0 rounded-control border border-line bg-raised px-3 text-sm';

export function ExchangesBoard({ data, actorId, initialShiftId }: { data: Dashboard; actorId: string; initialShiftId?: string }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [offeredId, setOfferedId] = useState('');
  const [requestedId, setRequestedId] = useState('');
  const [message, setMessage] = useState('');
  const [replacementId, setReplacementId] = useState(data.shifts.some((shift) => shift.id === initialShiftId) ? initialShiftId! : '');
  const [suggestions, setSuggestions] = useState<Awaited<ReturnType<typeof suggestPublishedShiftReplacements>> | null>(null);
  const [exceptionReason, setExceptionReason] = useState('');
  const [swapReasons, setSwapReasons] = useState<Record<string, string>>({});
  const [candidateId, setCandidateId] = useState('');
  const [preview, setPreview] = useState<Preview | null>(null);
  const ownShifts = data.shifts.filter((shift) => shift.userId === actorId);
  const peerShifts = data.shifts.filter((shift) => shift.userId !== actorId);
  const replacement = data.shifts.find((shift) => shift.id === replacementId);
  const currentPreview = preview?.shiftId === replacementId && preview.candidateId === candidateId ? preview : null;
  function mutate(fn: () => Promise<{ ok: boolean; error?: string }>, confirmation: string) {
    setError(null); setSuccess(null);
    start(async () => {
      try {
        const result = await fn();
        if (!result.ok) { setError(result.error ?? 'Actualisez la page avant de réessayer.'); router.refresh(); return; }
        setSuccess(confirmation); setPreview(null); router.refresh();
      } catch { setError('La connexion a été interrompue. Actualisez pour vérifier le résultat avant de réessayer.'); }
    });
  }
  return <div className="space-y-5">
    {!data.canCreate && <Alert level="info">Les nouveaux échanges et remplacements sont désactivés pour cette équipe. Les propositions déjà reçues restent à traiter ci-dessous.</Alert>}
    {error && <Alert level="danger">{error}</Alert>}
    {success && <Alert level="success">{success}</Alert>}
    {data.canManage && data.canCreate && <Card aria-label="Préparer un remplacement" className="space-y-4">
      <div><h2 className="font-semibold">Préparer un remplacement</h2><p className="mt-1 text-sm text-muted">Vérifiez la disponibilité, les compétences et la charge avant de choisir la nouvelle affectation.</p></div>
      <div className="grid min-w-0 gap-3 md:grid-cols-2">
        <label className="min-w-0 text-sm font-medium">Créneau à remplacer<select className={field} value={replacementId} onChange={(event) => { setReplacementId(event.target.value); setPreview(null); setSuggestions(null); }}>
          <option value="">Choisir un créneau publié</option>{data.shifts.map((shift) => <option key={shift.id} value={shift.id}>{shiftLabel(shift)} · {shift.userName}</option>)}
        </select></label>
        <label className="min-w-0 text-sm font-medium">Nouvelle personne<select className={field} value={candidateId} onChange={(event) => { setCandidateId(event.target.value); setPreview(null); }}>
          <option value="">Choisir un collègue</option>{data.members.filter((member) => member.id !== replacement?.userId).map((member) => <option key={member.id} value={member.id}>{member.name}</option>)}
        </select></label>
      </div>
      <Button variant="secondary" disabled={!replacementId || pending} onClick={() => { setError(null); setSuggestions(null); start(async () => { try { const result = await suggestPublishedReplacementsAction(replacementId); if (result.ok) setSuggestions(result.data); else setError(result.error); } catch { setError('La recherche n’a pas abouti. Réessayez.'); } }); }}>Comparer les remplaçants disponibles</Button>
      {suggestions?.shiftId === replacementId && <section aria-label="Remplaçants du planning publié" className="space-y-3"><p className="text-xs text-muted">Classement : obstacles, points à vérifier, nuits et week-ends rapportés au rythme, charge puis volume de la semaine. Historique du {formatMediumFr(suggestions.historyStart)} au {formatMediumFr(suggestions.historyEnd)}. Le choix reste à prévisualiser puis à confirmer.</p><ul className="max-h-96 space-y-2 overflow-y-auto">{suggestions.candidates.map((candidate) => <li key={candidate.userId} className="space-y-2 rounded-control border border-line p-3"><div className="flex flex-wrap items-center justify-between gap-2"><strong className="text-sm">{candidate.name}</strong><Pill tone={candidate.eligible ? 'success' : 'danger'}>{candidate.eligible ? 'Possible' : 'À revoir'}</Pill></div><p className="text-xs text-muted">{hours(candidate.weekMinutesAfter)} sur la semaine après remplacement{candidate.history ? ` · ${candidate.history.nights} nuits · ${candidate.history.weekends} week-ends sur la période` : ''}</p>{candidate.history && <p className="text-xs text-muted">{candidate.history.loadRatio === null ? 'Rythme de référence non renseigné sur toute la période' : `${Math.round(candidate.history.loadRatio * 100)} % du rythme prévu sur la période`}</p>}{candidate.issues.map((issue) => <p key={issue.code} className="text-xs text-muted">{issue.message}</p>)}<Button size="sm" variant="secondary" disabled={!candidate.eligible || pending} onClick={() => { setCandidateId(candidate.userId); setPreview(null); setSuggestions(null); }}>Choisir {candidate.name}</Button></li>)}</ul>{!suggestions.candidates.length && <p className="text-sm text-muted">Aucun autre membre à examiner.</p>}</section>}
      <Button disabled={!replacementId || !candidateId || pending} onClick={() => {
        setError(null); setSuccess(null); setPreview(null);
        start(async () => { try { const result = await previewReplacementAction({ shiftId: replacementId, candidateId });
          if (result.ok) setPreview(result.data); else setError(result.error);
        } catch { setError('La prévisualisation n’a pas abouti. Réessayez.'); } });
      }}>Prévisualiser le remplacement</Button>
      {currentPreview && <div className="space-y-3 rounded-control bg-sunken p-4" aria-live="polite">
        <p className="text-sm font-semibold">{currentPreview.eligible ? 'Remplacement possible' : 'Remplacement à revoir'}</p>
        <p className="text-sm text-muted">Charge prévue après remplacement : {hours(currentPreview.weekMinutesAfter)} sur la semaine du créneau.</p>
        {currentPreview.issues.length > 0 && <ul className="list-disc space-y-1 pl-5 text-sm">{currentPreview.issues.map((issue) => <li key={issue.code}>{issue.message}</li>)}</ul>}
        {currentPreview.eligible && currentPreview.issues.some((issue) => issue.level === 'warn') && <label className="grid gap-1 text-sm">Motif d’acceptation des avertissements<textarea className={field} minLength={10} maxLength={1000} value={exceptionReason} onChange={(event) => setExceptionReason(event.target.value)} /><span className="text-xs text-muted">Conservé dans l’audit : n’y mentionnez ni motif d’absence ni information de santé.</span></label>}
        {currentPreview.eligible && <><p className="text-sm text-muted">Le planning sera modifié et les deux personnes seront informées dans Tempo.</p>
          <Button disabled={pending} onClick={() => mutate(() => applyReplacementAction({ shiftId: currentPreview.shiftId, candidateId: currentPreview.candidateId, version: currentPreview.version, exceptionReason }), 'Le remplacement est appliqué au planning.')}>Appliquer ce remplacement</Button></>}
      </div>}
    </Card>}
    {data.canCreate && <Card aria-label="Proposer un échange" className="space-y-4">
      <div><h2 className="font-semibold">Proposer un échange</h2><p className="mt-1 text-sm text-muted">Votre collègue donne d’abord son accord. Un responsable valide ensuite les deux nouvelles affectations.</p></div>
      {ownShifts.length === 0 || peerShifts.length === 0 ? <p className="text-sm text-muted">Un échange nécessite votre créneau et celui d’un collègue, publiés à venir dans cette équipe.</p> : <>
        <div className="grid min-w-0 gap-3 md:grid-cols-2">
          <label className="min-w-0 text-sm font-medium">Mon créneau<select className={field} value={offeredId} onChange={(event) => setOfferedId(event.target.value)}><option value="">Choisir mon créneau</option>{ownShifts.map((shift) => <option key={shift.id} value={shift.id}>{shiftLabel(shift)}</option>)}</select></label>
          <label className="min-w-0 text-sm font-medium">Créneau du collègue<select className={field} value={requestedId} onChange={(event) => setRequestedId(event.target.value)}><option value="">Choisir le créneau souhaité</option>{peerShifts.map((shift) => <option key={shift.id} value={shift.id}>{shiftLabel(shift)} · {shift.userName}</option>)}</select></label>
        </div>
        <label className="block text-sm font-medium">Message au collègue et au responsable (facultatif)<textarea maxLength={500} rows={2} className={`${field} py-2`} value={message} onChange={(event) => setMessage(event.target.value)} /></label>
        <Button disabled={!offeredId || !requestedId || pending} onClick={() => {
          const offered = ownShifts.find((shift) => shift.id === offeredId); const requested = peerShifts.find((shift) => shift.id === requestedId);
          if (!offered || !requested) return;
          mutate(() => proposeSwapAction({ offeredShiftId: offered.id, requestedShiftId: requested.id, offeredVersion: offered.version, requestedVersion: requested.version, message }), 'La proposition a été envoyée au collègue.');
        }}>Demander l’accord du collègue</Button>
      </>}
    </Card>}
    <section aria-label="Échanges à suivre" className="space-y-3">
      <h2 className="font-semibold">Échanges à suivre</h2>
      {data.swaps.length === 0 && <Card><p className="text-sm text-muted">Aucun échange en attente ni récent dans votre périmètre.</p></Card>}
      {data.swaps.map((swap) => <Card key={`${swap.id}:${swap.version}`} id={swap.id} className="space-y-3">
        <div className="flex flex-wrap items-start justify-between gap-2"><h3 className="text-sm font-semibold">{swap.requesterName} ↔ {swap.recipientName}</h3><Pill tone={swap.status === 'APPROVED' ? 'success' : ['PEER_PENDING', 'MANAGER_PENDING'].includes(swap.status) ? 'warning' : 'neutral'}>{swap.status === 'STALE' && swap.invalidationReason === 'STARTED' ? 'Échange expiré — le premier service a commencé' : labels[swap.status]}</Pill></div>
        <p className="text-sm">{swap.requesterName} propose {shiftLabel(swap.offered)} contre {shiftLabel(swap.requested)}.</p>
        {swap.message && <p className="whitespace-pre-line rounded-control bg-sunken p-3 text-sm">{swap.message}</p>}
        <div className="flex flex-wrap gap-2">
          {swap.status === 'PEER_PENDING' && swap.recipientId === actorId && <>
            <Button disabled={pending} onClick={() => mutate(() => respondSwapAction({ id: swap.id, version: swap.version, action: 'peer_accept' }), 'Votre accord est enregistré. La validation du responsable reste nécessaire.')}>J’accepte cet échange</Button>
            <Button variant="secondary" disabled={pending} onClick={() => mutate(() => respondSwapAction({ id: swap.id, version: swap.version, action: 'peer_decline' }), 'La proposition est refusée.')}>Je refuse cet échange</Button>
          </>}
          {swap.status === 'MANAGER_PENDING' && data.canManage && ![swap.requesterId, swap.recipientId].includes(actorId) && <>
            <label className="grid w-full gap-1 text-sm">Justification si une règle avertit lors de la validation<textarea className={field} maxLength={1000} value={swapReasons[swap.id] ?? ''} onChange={(event) => setSwapReasons({ ...swapReasons, [swap.id]: event.target.value })} placeholder="Obligatoire si une règle de l’équipe avertit (repos, durée, volume, jours d’affilée ou pause)." /></label>
            <Button disabled={pending} onClick={() => mutate(() => respondSwapAction({ id: swap.id, version: swap.version, action: 'manager_approve', exceptionReason: swapReasons[swap.id] }), 'L’échange est validé et appliqué au planning.')}>Valider et appliquer l’échange</Button>
            <Button variant="secondary" disabled={pending} onClick={() => mutate(() => respondSwapAction({ id: swap.id, version: swap.version, action: 'manager_decline' }), 'L’échange n’est pas validé.')}>Ne pas valider</Button>
          </>}
          {['PEER_PENDING', 'MANAGER_PENDING'].includes(swap.status) && swap.requesterId === actorId && <Button variant="ghost" disabled={pending} onClick={() => mutate(() => respondSwapAction({ id: swap.id, version: swap.version, action: 'cancel' }), 'La proposition est annulée.')}>Annuler ma proposition</Button>}
          {swap.status === 'MANAGER_PENDING' && swap.recipientId === actorId && <Button variant="secondary" disabled={pending} onClick={() => mutate(() => respondSwapAction({ id: swap.id, version: swap.version, action: 'peer_retract' }), 'Votre accord est retiré. Le planning reste inchangé.')}>Retirer mon accord</Button>}
        </div>
        {swap.status === 'MANAGER_PENDING' && data.canManage && [swap.requesterId, swap.recipientId].includes(actorId) && <p className="text-sm text-muted">Un autre responsable doit valider cet échange auquel vous participez.</p>}
      </Card>)}
    </section>
  </div>;
}
