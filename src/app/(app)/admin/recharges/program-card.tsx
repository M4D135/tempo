'use client';

import { useState, useTransition } from 'react';
import { Alert, Button, Card, Pill } from '@/components/ui';
import { catchUpRechargeAction, previewRechargeCatchUpAction } from './actions';
import { RechargeStatusButton } from './status-button';
import { RechargeForm, type RechargeProgramInitial } from './recharge-form';
import type { RechargeCatchUpPreview } from '@/server/services/recharge-programs';

interface LeaveTypeOption { id: string; label: string }
interface TeamOption { id: string; name: string }
interface UserOption { id: string; name: string }

export interface ProgramData extends RechargeProgramInitial {
  status: 'ACTIVE' | 'PAUSED';
  version: number;
  leaveTypeLabel: string;
  activationEffectiveDate: string | null;
}

export interface RunData {
  id: string;
  occurrenceDate: string;
  status: string;
  posted: number;
  skipped: number;
  failed: number;
  programVersion: number;
  quantity: number;
  replayable: boolean;
}

const CADENCE_LABEL: Record<string, string> = { ONCE: 'Ponctuelle', MONTHLY: 'Mensuelle', YEARLY: 'Annuelle' };
const SCOPE_LABEL: Record<string, string> = { ALL_ACTIVE: 'Tous les actifs', TEAM: 'Équipe', USERS: 'Personnes choisies' };
const RUN_LABEL: Record<string, string> = {
  POSTED: 'Créditée',
  COMPLETED: 'Soldée sans crédit',
  PARTIAL: 'Partielle',
  SKIPPED: 'Ignorée',
  FAILED: 'Échouée',
  DEFERRED: 'Différée (clôture en cours)',
  RUNNING: 'En cours',
};

export function RechargeProgramCard({ program, runs, next, canManage, leaveTypes, teams, users }: {
  program: ProgramData;
  runs: RunData[];
  next: string | null;
  canManage: boolean;
  leaveTypes: LeaveTypeOption[];
  teams: TeamOption[];
  users: UserOption[];
}) {
  const [editing, setEditing] = useState(false);
  const [catchUpDate, setCatchUpDate] = useState(
    runs.find((run) => run.replayable)?.occurrenceDate ?? runs[0]?.occurrenceDate ?? program.firstDate,
  );
  const [catchUpPreview, setCatchUpPreview] = useState<RechargeCatchUpPreview | null>(null);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [pending, start] = useTransition();

  function onPrepareCatchUp() {
    setMessage(null);
    setCatchUpPreview(null);
    start(async () => {
      const r = await previewRechargeCatchUpAction(program.id, catchUpDate);
      if (r.ok) {
        setCatchUpPreview(r.preview);
        if (!r.preview.hash) setMessage({ ok: false, text: 'Toutes les écritures de cette occurrence sont déjà présentes : aucun rattrapage nécessaire.' });
      } else {
        setMessage({ ok: false, text: r.error });
      }
    });
  }

  function onConfirmCatchUp() {
    if (!catchUpPreview?.hash) return;
    const { occurrenceDate, hash } = catchUpPreview;
    setMessage(null);
    start(async () => {
      const r = await catchUpRechargeAction(program.id, occurrenceDate, hash);
      setMessage({ ok: r.ok, text: r.ok ? r.message ?? 'Rattrapage effectué.' : r.error ?? 'Rattrapage impossible.' });
      if (r.ok) setCatchUpPreview(null);
    });
  }

  if (editing) {
    return (
      <Card>
        <div className="mb-3 flex items-center justify-between">
          <h3 className="font-medium">Modifier « {program.name} »</h3>
          <Button type="button" size="sm" variant="ghost" onClick={() => setEditing(false)}>Fermer</Button>
        </div>
        <RechargeForm leaveTypes={leaveTypes} teams={teams} users={users} program={program} onDone={() => setEditing(false)} />
      </Card>
    );
  }

  const replayable = runs.filter((run) => run.replayable);

  return (
    <Card>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium">{program.name}</span>
            <Pill tone={program.status === 'ACTIVE' ? 'success' : 'neutral'}>
              {program.status === 'ACTIVE' ? 'Actif' : 'En pause'}
            </Pill>
            <span className="text-xs text-muted">v{program.version}</span>
          </div>
          <p className="text-sm text-muted">
            {CADENCE_LABEL[program.cadence]} · {SCOPE_LABEL[program.scope]} · {program.leaveTypeLabel} · {program.quantity} j
            {next ? ` · prochaine : ${next}` : ' · plus d’occurrence'}
          </p>
          {program.reason && <p className="text-xs text-muted">Motif : {program.reason}</p>}
          {program.status === 'ACTIVE' && program.activationEffectiveDate && (
            <p className="text-xs text-muted">Crédite depuis le {program.activationEffectiveDate} (aucun rattrapage implicite du passé).</p>
          )}
        </div>
        {canManage && (
          <div className="flex flex-wrap gap-2">
            <Button type="button" size="sm" variant="ghost" onClick={() => setEditing(true)}>Modifier</Button>
            <RechargeStatusButton id={program.id} active={program.status === 'ACTIVE'} />
          </div>
        )}
      </div>

      {runs.length > 0 && (
        <div className="mt-3 border-t border-line pt-2 text-xs text-muted">
          <p className="font-medium">Historique des exécutions</p>
          <ul>
            {runs.slice(0, 8).map((r) => (
              <li key={r.id}>
                {r.occurrenceDate} · {RUN_LABEL[r.status] ?? r.status} · {r.posted} crédité(s), {r.skipped} ignoré(s), {r.failed} échec(s) · v{r.programVersion} · {r.quantity} j
                {r.replayable ? ' · rejouable' : ''}
              </li>
            ))}
          </ul>
        </div>
      )}

      {canManage && (
        <div className="mt-3 space-y-2 border-t border-line pt-3">
          <div className="flex flex-wrap items-end gap-2">
            <label className="text-xs text-muted">Rattraper une occurrence échouée ou partielle
              <select
                className="h-9 px-2 rounded-control border border-line bg-raised text-fg text-sm"
                value={catchUpDate}
                disabled={program.status !== 'ACTIVE' || replayable.length === 0}
                onChange={(e) => { setCatchUpDate(e.target.value); setCatchUpPreview(null); }}
              >
                {replayable.length === 0 && <option value="">Aucune occurrence rejouable</option>}
                {replayable.map((r) => (
                  <option key={r.id} value={r.occurrenceDate}>
                    {r.occurrenceDate} · {RUN_LABEL[r.status] ?? r.status} · {r.posted} crédit(s), {r.failed} échec(s)
                  </option>
                ))}
              </select>
            </label>
            <Button
              type="button"
              size="sm"
              variant="secondary"
              loading={pending}
              disabled={program.status !== 'ACTIVE' || replayable.length === 0}
              onClick={onPrepareCatchUp}
            >
              Préparer le rattrapage
            </Button>
          </div>
          <p className="text-xs text-muted">
            {program.status !== 'ACTIVE'
              ? 'Réactivez le programme pour rattraper une occurrence.'
              : replayable.length > 0
                ? `${replayable.length} occurrence(s) rejouable(s). Le rattrapage complète uniquement les écritures manquantes du lot gelé, sans ajouter les entrants ultérieurs.`
                : 'Aucune occurrence échouée ou partielle à rattraper.'}
          </p>

          {catchUpPreview && (
            <div className="rounded-control border border-line bg-raised p-3 text-sm" role="status" aria-live="polite">
              <p className="font-medium">Aperçu du rattrapage du {catchUpPreview.occurrenceDate}</p>
              <p className="text-muted">
                {catchUpPreview.alreadyPosted} écriture(s) déjà présente(s) sur {catchUpPreview.totalTargets} bénéficiaire(s) gelé(s) · {catchUpPreview.quantity} j par personne.
              </p>
              {catchUpPreview.creditable.length > 0 ? (
                <>
                  <p className="text-muted">
                    {catchUpPreview.creditable.length} bénéficiaire(s) créditables ({catchUpPreview.creditable.length * catchUpPreview.quantity} j au total) : {catchUpPreview.creditable.map((u) => u.name).join(', ')}.
                  </p>
                  {catchUpPreview.ignored.length > 0 && (
                    <p className="text-muted">
                      Ignoré(s) : {catchUpPreview.ignored.map((u) => `${u.name} (${u.reason})`).join(', ')}.
                    </p>
                  )}
                  <div className="mt-2 flex flex-wrap gap-2">
                    <Button type="button" size="sm" loading={pending} onClick={onConfirmCatchUp}>Confirmer le rattrapage</Button>
                    <Button type="button" size="sm" variant="ghost" disabled={pending} onClick={() => setCatchUpPreview(null)}>Annuler</Button>
                  </div>
                </>
              ) : (
                <p className="text-muted">
                  Aucun bénéficiaire à créditer{catchUpPreview.ignored.length > 0 ? ` : ${catchUpPreview.ignored.map((u) => `${u.name} (${u.reason})`).join(', ')}` : ' : toutes les écritures sont déjà présentes'}.
                </p>
              )}
            </div>
          )}
        </div>
      )}

      {message && <div className="mt-3"><Alert level={message.ok ? 'success' : 'danger'}>{message.text}</Alert></div>}
    </Card>
  );
}
