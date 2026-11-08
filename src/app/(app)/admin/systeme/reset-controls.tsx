'use client';

import { useEffect, useRef, useState, useTransition, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { Alert, Button, Card } from '@/components/ui';
import {
  cancelResetAction, prepareResetAction, resetStatusAction,
  type ResetActionResult, type ResetInspection, type ResetPrepared,
} from './actions';

const FIELD = 'mt-1 block w-full rounded-control border border-line bg-surface px-3 py-2 text-fg';
const STATUS: Record<string, string> = {
  prepared: 'Autorisation en attente de l’opérateur.', pending: 'Autorisation en attente de l’opérateur.',
  cancelled: 'Autorisation annulée.', expired: 'Autorisation expirée. Préparez une nouvelle demande.',
  executing: 'Maintenance en cours. L’environnement peut être indisponible.',
  database_reset_uploads_pending: 'La base a été remise à zéro. L’opérateur doit encore terminer le traitement des fichiers.',
  completed: 'Remise à zéro terminée. Reconnectez-vous avec le compte administrateur conservé.',
};

export function ResetControls({ inspection }: { inspection: ResetInspection }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [prepared, setPrepared] = useState<ResetPrepared | null>(null);
  const [feedback, setFeedback] = useState('');
  const [failed, setFailed] = useState(false);
  const [expired, setExpired] = useState(false);
  const feedbackRef = useRef<HTMLParagraphElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
  const ready = inspection.readiness === 'ready';

  useEffect(() => {
    if (!prepared?.nonce) return;
    const remaining = Date.parse(prepared.expiresAt) - Date.now();
    const expire = () => {
      setPrepared((current) => current ? { ...current, nonce: '' } : null);
      setExpired(true);
      setFeedback('Autorisation expirée. Préparez une nouvelle demande.');
    };
    const timer = window.setTimeout(expire, Math.max(0, remaining));
    return () => window.clearTimeout(timer);
  }, [prepared]);
  useEffect(() => { if (feedback && failed) feedbackRef.current?.focus(); }, [feedback, failed]);

  function errorResult<T>(result: ResetActionResult<T>): result is { ok: false; error: string; reauthenticate?: boolean } {
    if (result.ok) return false;
    setFailed(true); setFeedback(result.error);
    if (result.reauthenticate) { setPrepared(null); router.replace('/login'); router.refresh(); }
    return true;
  }

  function prepare(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setFeedback(''); setFailed(false); setPrepared(null); setExpired(false);
    start(async () => {
      try {
        const result = await prepareResetAction(form);
        if (!errorResult(result)) {
          setPrepared(result.data);
          setFeedback('Autorisation préparée. Aucune donnée n’a été effacée.');
        }
      } catch {
        setFailed(true); setFeedback('Préparation non confirmée. Actualisez la page pour vérifier son état.');
      } finally {
        form.delete('password');
        if (passwordRef.current) passwordRef.current.value = '';
      }
    });
  }

  function checkOrCancel(cancel: boolean) {
    if (!prepared) return;
    const requestId = prepared.requestId;
    setFailed(false);
    start(async () => {
      try {
        const result = cancel ? await cancelResetAction(requestId) : await resetStatusAction(requestId);
        if (errorResult(result)) return;
        const status = result.data.status;
        setFeedback(STATUS[status] ?? 'État mis à jour. Consultez l’opérateur avant toute nouvelle préparation.');
        if (!['prepared', 'pending'].includes(status)) setPrepared((current) => current ? { ...current, nonce: '' } : null);
        if (status === 'cancelled' || status === 'expired') { setPrepared(null); setExpired(false); }
        if (status === 'completed') { setPrepared(null); router.replace('/login'); router.refresh(); }
      } catch { setFailed(true); setFeedback('État non confirmé. L’autorisation peut encore être active ; réessayez ou attendez son expiration.'); }
    });
  }

  return <div className="space-y-5">
    <Card className="space-y-3">
      <h2 className="font-semibold">Cible de l’opération</h2>
      <dl className="grid gap-3 text-sm sm:grid-cols-2">
        {[['Environnement', inspection.target.environment], ['Base concernée', inspection.target.databaseName],
          ['Organisation', inspection.target.organizationLabel], ['Administrateur conservé', `${inspection.retainedAdmin.displayName} (${inspection.retainedAdmin.login})`]]
          .map(([label, value]) => <div key={label}><dt className="text-muted">{label}</dt><dd className="font-medium break-all">{value}</dd></div>)}
      </dl>
      <p className="text-sm text-muted">Comptes concernés : {inspection.counts.users}. Enregistrements d’activité : {inspection.counts.activity}. Fichiers : {inspection.counts.files === null ? 'décompte vérifié par l’opérateur avant exécution' : inspection.counts.files}. Identités locales de l’autorité : {inspection.counts.identitySubjects}.</p>
    </Card>
    <Alert level="danger" title="Ce qui disparaîtra">
      <p>Les autres comptes, les absences, les soldes et leur historique, les équipes, les notifications, les imports, les fichiers et les programmes de recharge de cet environnement seront supprimés.</p>
      <p className="mt-2">Le socle de configuration sera reconstruit, sans compte de démonstration ni solde initial. L’administrateur indiqué conserve ses identifiants ; toutes les sessions ouvertes seront fermées.</p>
      <p className="mt-2">{inspection.identityEffect === 'host'
        ? 'Cet environnement détient les identités partagées : les autres identités seront révoquées, y compris leur accès à DEV. Les anciennes sessions partagées de l’administrateur seront aussi révoquées.'
        : inspection.identityEffect === 'client'
          ? 'Les identités et les données métier de l’environnement principal ne seront pas modifiées. Seuls les comptes, liens et données locaux sont concernés.'
          : 'Les identifiants de l’administrateur restent locaux à cet environnement.'}</p>
    </Alert>
    {!ready && <Alert level="warning">{inspection.disabledReason || 'La préparation est désactivée. L’exploitant doit la rendre disponible avant toute demande.'}</Alert>}
    <Card>
      <form onSubmit={prepare} className="space-y-4" aria-label="Préparation de la remise à zéro">
        <h2 className="font-semibold">Première confirmation</h2>
        <p className="text-sm text-muted">Cible à recopier : <strong className="text-fg break-all">{inspection.firstConfirmation}</strong></p>
        <input type="hidden" name="planDigest" value={inspection.planDigest} />
        <label className="block text-sm" htmlFor="reset-confirmation">Recopiez exactement la cible affichée
          <input className={FIELD} id="reset-confirmation" name="confirmation" required maxLength={300} autoComplete="off" spellCheck={false} disabled={!ready || pending || Boolean(prepared)} />
        </label>
        <label className="block text-sm" htmlFor="reset-password">Votre mot de passe actuel
          <input ref={passwordRef} className={FIELD} id="reset-password" name="password" type="password" required maxLength={200} autoComplete="current-password" data-sensitive disabled={!ready || pending || Boolean(prepared)} />
        </label>
        <Button type="submit" loading={pending} disabled={!ready || Boolean(prepared)}>Préparer la remise à zéro</Button>
        <p className="text-xs text-muted">L’autorisation expire après {Math.floor(inspection.validitySeconds / 60)} minutes. L’exécution opérateur exigera une seconde confirmation et une sauvegarde réellement restaurée.</p>
      </form>
    </Card>
    {prepared && <Card className="space-y-3">
      <h2 className="font-semibold">Autorisation à transmettre à l’opérateur</h2>
      <p className="text-sm">Référence : <span className="font-mono break-all">{prepared.requestId}</span></p>
      <p className="text-sm">Valable jusqu’au <time dateTime={prepared.expiresAt}>{new Date(prepared.expiresAt).toLocaleString('fr-FR')}</time>.</p>
      {prepared.nonce && <label className="block text-sm" htmlFor="reset-nonce">Code à usage unique
        <input id="reset-nonce" type="password" readOnly autoComplete="off" value={prepared.nonce} data-sensitive className={FIELD} />
      </label>}
      {prepared.nonce && <Button variant="secondary" type="button" onClick={async () => {
        try { await navigator.clipboard.writeText(prepared.nonce); setFeedback('Code copié. Transmettez-le uniquement par le canal privé de l’opérateur.'); }
        catch { setFailed(true); setFeedback('Copie indisponible. Sélectionnez le champ du code et utilisez la copie de votre navigateur.'); }
      }}>Copier le code</Button>}
      <p className="text-sm text-muted">Le code doit être fourni à la commande d’exploitation par son entrée privée, jamais dans une adresse ou un argument de commande. La seconde confirmation sera « REINITIALISER {inspection.firstConfirmation} ».</p>
      <p className="text-xs text-muted">Une actualisation masque définitivement ce code. Quitter la page n’annule pas l’autorisation. Une nouvelle préparation annulera la précédente ; sinon elle reste valable jusqu’à expiration ou annulation explicite.</p>
      {expired && <p className="text-sm text-muted">Le code a expiré et a été effacé de cet écran.</p>}
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="secondary" loading={pending} onClick={() => checkOrCancel(false)}>Vérifier l’état</Button>
        <Button type="button" variant="secondary" loading={pending} onClick={() => checkOrCancel(true)}>Annuler cette autorisation</Button>
      </div>
    </Card>}
    {feedback && <p ref={feedbackRef} tabIndex={-1} role={failed ? 'alert' : 'status'} className={`rounded-control px-3 py-2 text-sm ${failed ? 'bg-danger-soft text-danger' : 'bg-raised text-fg'}`}>{feedback}</p>}
  </div>;
}
