'use client';
import { useState, useTransition } from 'react';
import { Alert, Button, Card } from '@/components/ui';
import type { AccrualCatchupInput } from '@/server/domain/accrual';
import type { AccrualStatus } from '@/server/services/accrual-entry';
import type { AccrualCatchupPreview, applyAccrualCatchup } from '@/server/services/accrual-catchup';
import { applyAccrualCatchupAction, previewAccrualCatchupAction } from './catchup-actions';

const field = 'w-full h-10 px-3 rounded-control border border-line bg-raised';
const labels: Record<AccrualStatus, string> = { READY: 'À créditer', ALREADY_POSTED: 'Déjà acquis', PROTECTED: 'Compte gelé, clos ou période modifiée', INACTIVE: 'Personne ou type inactif', NO_POLICY: 'Pas de taux applicable', INVALID_RATE: 'Taux invalide' };
export function AccrualCatchupForm({ month, users, types }: { month: string; users: { id: string; name: string }[]; types: { id: string; label: string }[] }) {
  const [input, setInput] = useState<AccrualCatchupInput>({ fromMonth: month, toMonth: month });
  const [preview, setPreview] = useState<AccrualCatchupPreview>();
  const [confirmed, setConfirmed] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<Awaited<ReturnType<typeof applyAccrualCatchup>>>();
  const [pending, start] = useTransition();
  const change = (next: AccrualCatchupInput) => { setInput(next); setPreview(undefined); setConfirmed(false); setError(''); setResult(undefined); };
  return <Card className="space-y-4 p-5" aria-label="Rattrapage des acquisitions">
    <h2 className="font-semibold">Rattraper des acquisitions</h2>
    <p className="text-sm text-muted">Cette opération ponctuelle utilise les personnes et types actuellement actifs et le taux applicable au premier jour de chaque mois. Elle ne reconstitue ni les dates d’embauche, ni les temps partiels, ni les absences passées. Vérifiez les droits avant de confirmer. Elle n’active aucune tâche automatique.</p>
    {error && <Alert level="danger">{error}</Alert>}
    {result && <Alert level={result.failed ? 'warning' : 'success'}>{result.posted} acquisition(s) ajoutée(s), {result.alreadyPosted} déjà acquise(s), {result.excluded} exclue(s), {result.failed} en échec.{result.failed > 0 && ' Recalculez l’aperçu pour reprendre les lignes restantes ; les crédits réussis ne seront pas doublés.'}</Alert>}
    {!!result?.failedRows.length && <ul className="space-y-1 text-sm">{result.failedRows.map((row) => <li key={`${row.userId}:${row.leaveTypeId}:${row.month}`}>{row.userName} · {row.leaveTypeLabel} · {row.month} : {row.code === 'accrual_preview_changed' ? 'règles ou compte modifiés' : row.code === 'forbidden' ? 'droit de gestion retiré' : 'crédit non confirmé ; recalculer l’aperçu'}.</li>)}</ul>}
    <form onSubmit={(event) => { event.preventDefault(); setError(''); setResult(undefined); setPreview(undefined); setConfirmed(false); start(async () => {
      try { const response = await previewAccrualCatchupAction(input); if (response.error) setError(response.error); else setPreview(response.preview); }
      catch { setError('L’aperçu n’a pas pu être calculé. Réessayez.'); }
    }); }}>
      <fieldset disabled={pending} className="grid gap-3 sm:grid-cols-2">
        <label className="grid gap-1 text-sm">Premier mois<input className={field} type="month" min="1970-01" max={month} required value={input.fromMonth} onChange={(event) => change({ ...input, fromMonth: event.target.value })} /></label>
        <label className="grid gap-1 text-sm">Dernier mois<input className={field} type="month" min={input.fromMonth} max={month} required value={input.toMonth} onChange={(event) => change({ ...input, toMonth: event.target.value })} /></label>
        <label className="grid gap-1 text-sm">Personne<select className={field} value={input.userId ?? ''} onChange={(event) => change({ ...input, userId: event.target.value || undefined })}><option value="">Toutes les personnes actives</option>{users.map((user) => <option key={user.id} value={user.id}>{user.name}</option>)}</select></label>
        <label className="grid gap-1 text-sm">Type de congé<select className={field} value={input.leaveTypeId ?? ''} onChange={(event) => change({ ...input, leaveTypeId: event.target.value || undefined })}><option value="">Tous les types avec acquisition</option>{types.map((type) => <option key={type.id} value={type.id}>{type.label}</option>)}</select></label>
        <div className="sm:col-span-2"><Button type="submit" variant="secondary" loading={pending}>Calculer l’aperçu</Button><p className="mt-2 text-xs text-muted">Douze mois et 500 lignes au maximum par opération. Aucun solde n’est modifié par l’aperçu.</p></div>
      </fieldset>
    </form>
    {preview && <div className="space-y-4">
      <p className="text-sm" role="status">{preview.summary.ready} acquisition(s) à créditer, soit {preview.summary.days.toLocaleString('fr-FR')} jour(s). {preview.summary.alreadyPosted} déjà acquise(s), {preview.summary.excluded} exclue(s). Environnement : {preview.environment}.</p>
      {preview.rows.length > 0 ? <div className="max-h-96 overflow-auto rounded-control border border-line" tabIndex={0} role="region" aria-label="Détail des acquisitions à examiner"><table className="hidden w-full text-left text-sm sm:table"><thead><tr className="border-b border-line bg-sunken">{['Personne', 'Type', 'Mois', 'Période de solde', 'Taux', 'État'].map((title) => <th key={title} scope="col" className="p-2">{title}</th>)}</tr></thead><tbody>{preview.rows.map((row) => <tr key={row.sourceKey} className="border-b border-line"><td className="p-2">{row.userName}</td><td className="p-2">{row.leaveTypeLabel}</td><td className="p-2 whitespace-nowrap">{row.month}</td><td className="p-2">{row.periodStart} → {row.periodEnd}</td><td className="p-2">{row.quantity.toLocaleString('fr-FR')} j{row.policyId && <span className="block text-xs text-muted">Politique : {row.policyValidFrom ?? "sans début"} → {row.policyValidTo ?? "sans fin"}</span>}</td><td className="p-2">{labels[row.status]}</td></tr>)}</tbody></table><ul className="divide-y divide-line sm:hidden">{preview.rows.map((row) => <li key={row.sourceKey} className="space-y-2 p-3 text-sm"><p className="font-medium">{row.userName} · {row.leaveTypeLabel}</p><dl className="grid grid-cols-2 gap-2"><div><dt className="text-xs text-muted">Mois</dt><dd>{row.month}</dd></div><div><dt className="text-xs text-muted">Taux</dt><dd>{row.quantity.toLocaleString('fr-FR')} j</dd></div><div className="col-span-2"><dt className="text-xs text-muted">Période de solde</dt><dd>{row.periodStart} → {row.periodEnd}</dd></div>{row.policyId && <div className="col-span-2"><dt className="text-xs text-muted">Politique applicable</dt><dd>{row.policyValidFrom ?? 'Sans début'} → {row.policyValidTo ?? 'sans fin'}</dd></div>}<div className="col-span-2"><dt className="text-xs text-muted">État</dt><dd>{labels[row.status]}</dd></div></dl></li>)}</ul></div> : <p className="text-sm text-muted">Aucune acquisition pour cette sélection.</p>}
      {preview.summary.ready > 0 && <><label className="flex items-start gap-2 text-sm"><input type="checkbox" checked={confirmed} disabled={pending} onChange={(event) => setConfirmed(event.target.checked)} />J’ai vérifié les droits des personnes pour ces mois et je confirme le crédit dans l’environnement {preview.environment}.</label>
        <Button disabled={!confirmed} loading={pending} onClick={() => start(async () => {
          setError('');
          try { const response = await applyAccrualCatchupAction(input, { hash: preview.hash, environment: preview.environment, confirmed }); if (response.error) setError(response.error); else { setResult(response.result); setPreview(undefined); } }
          catch { setError('La réponse n’a pas été reçue. Recalculez l’aperçu : les crédits déjà réussis seront reconnus.'); }
          finally { setConfirmed(false); }
        })}>Confirmer le rattrapage</Button></>}
    </div>}
  </Card>;
}
