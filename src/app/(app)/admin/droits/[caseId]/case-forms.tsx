'use client';

import { useActionState } from 'react';
import { Alert, Button, Card } from '@/components/ui';
import { formatMediumFr } from '@/lib/dates';
import { cancelLeaveEntitlementCaseAction, decideLeaveEntitlementCaseAction, type CancelFormState, type DecideFormState } from './actions';
import type { LeaveEntitlementPreview } from '@/server/services/leave-entitlements';

interface CaseView {
  id: string;
  status: string;
  version: number;
  kind: 'SICK_CARRYOVER' | 'SPLITTING';
  sourcePeriodStart: string;
  quantity: number;
  basis: string;
  returnDate: string | null;
  informationDate: string | null;
  deadlineDate: string | null;
  rightsAlreadyCarried: boolean | null;
  creditSourceKey: string | null;
  creditedPeriodStart: string | null;
  decisionComment: string | null;
  decidedAt: string | null;
  decidedByName: string;
  cancelledByName: string;
  cancelledAt: string | null;
  personName: string;
  leaveTypeLabel: string;
}

const textarea = 'w-full min-h-24 px-3 py-2 rounded-control border border-line bg-raised';

function formatQuantity(value: number): string {
  return value.toLocaleString('fr-FR', { maximumFractionDigits: 2 });
}

function DecisionForm({ caseView, preview }: { caseView: CaseView; preview: LeaveEntitlementPreview }) {
  const [state, action, pending] = useActionState<DecideFormState, FormData>(decideLeaveEntitlementCaseAction, {});
  const values = state.error ? state.values : undefined;
  const value = (name: string, fallback = '') => values?.[name] ?? fallback;

  return (
    <Card className="p-5 space-y-4">
      <h2 className="font-semibold">Décision</h2>
      {state.error && <Alert level="danger">{state.error}</Alert>}
      {state.ok && <Alert level="success">Décision enregistrée.</Alert>}
      {preview.reason ? (
        <Alert level="warning">Crédit impossible : {preview.reason}</Alert>
      ) : (
        <p className="text-sm text-muted">
          Crédit prévu sur l’exercice <strong className="text-fg">{formatMediumFr(preview.targetPeriodStart)}</strong> : solde disponible {formatQuantity(preview.currentAvailable)} → {formatQuantity(preview.projectedAvailable)}
          {preview.requiresCarryDeclaration && ' — à condition de déclarer que ces jours n’ont pas été reportés par la clôture.'}
        </p>
      )}
      <form key={JSON.stringify([state, caseView.version])} action={action} className="space-y-4">
        <input type="hidden" name="caseId" value={caseView.id} />
        <input type="hidden" name="expectedVersion" value={String(caseView.version)} />
        <fieldset className="space-y-2">
          <legend className="text-sm font-medium text-fg">Décision</legend>
          <label className="flex items-center gap-2 text-sm">
            <input type="radio" name="decision" value="CREDIT" defaultChecked={value('decision', 'CREDIT') === 'CREDIT'} />
            <span>Créditer</span>
          </label>
          <label className="flex items-center gap-2 text-sm">
            <input type="radio" name="decision" value="NO_CREDIT" defaultChecked={value('decision', 'CREDIT') === 'NO_CREDIT'} />
            <span>Sans crédit</span>
          </label>
        </fieldset>
        {caseView.kind === 'SICK_CARRYOVER' && preview.sourceClosed && (
          <fieldset className="space-y-2">
            <legend className="text-sm font-medium text-fg">Jours déjà reportés par la clôture</legend>
            <label className="flex items-center gap-2 text-sm">
              <input type="radio" name="rightsAlreadyCarried" value="true" defaultChecked={value('rightsAlreadyCarried', 'unknown') === 'true'} />
              <span>Oui</span>
            </label>
            <label className="flex items-center gap-2 text-sm">
              <input type="radio" name="rightsAlreadyCarried" value="false" defaultChecked={value('rightsAlreadyCarried', 'unknown') === 'false'} />
              <span>Non</span>
            </label>
            <label className="flex items-center gap-2 text-sm">
              <input type="radio" name="rightsAlreadyCarried" value="unknown" defaultChecked={value('rightsAlreadyCarried', 'unknown') === 'unknown'} />
              <span>Je ne sais pas</span>
            </label>
            <p className="text-xs text-muted">« Je ne sais pas » empêche le crédit.</p>
          </fieldset>
        )}
        <label className="block text-sm">
          <span className="block text-muted mb-1">Commentaire (facultatif)</span>
          <textarea className={textarea} name="comment" maxLength={1000} defaultValue={value('comment')} />
        </label>
        <label className="flex items-start gap-2 text-sm text-muted">
          <input type="checkbox" name="confirm" value="on" defaultChecked={values?.confirm === 'on'} className="mt-0.5" />
          <span>Je confirme la décision.</span>
        </label>
        <Button type="submit" loading={pending}>Enregistrer la décision</Button>
      </form>
    </Card>
  );
}

function CancelForm({ caseView }: { caseView: CaseView }) {
  const [state, action, pending] = useActionState<CancelFormState, FormData>(cancelLeaveEntitlementCaseAction, {});
  const values = state.error ? state.values : undefined;
  return (
    <Card className="p-5 space-y-4">
      <h2 className="font-semibold">Annulation</h2>
      {state.error && <Alert level="danger">{state.error}</Alert>}
      {state.ok && <Alert level="success">Dossier annulé.</Alert>}
      <form key={JSON.stringify([state, caseView.version])} action={action} className="space-y-4">
        <input type="hidden" name="caseId" value={caseView.id} />
        <input type="hidden" name="expectedVersion" value={String(caseView.version)} />
        <label className="flex items-start gap-2 text-sm text-muted">
          <input type="checkbox" name="confirm" value="on" defaultChecked={values?.confirm === 'on'} className="mt-0.5" />
          <span>Je confirme l’annulation. Un dossier annulé n’est plus modifiable.</span>
        </label>
        <Button type="submit" variant="danger" loading={pending}>Annuler le dossier</Button>
      </form>
    </Card>
  );
}

export function CaseForms({ caseView, preview, canDecide, canManage, concernsViewer }: { caseView: CaseView; preview: LeaveEntitlementPreview | null; canDecide: boolean; canManage: boolean; concernsViewer: boolean }) {
  return (
    <div className="space-y-5">
      {caseView.status === 'OPEN' && canDecide && concernsViewer && (
        <Alert level="info">Ce dossier vous concerne : une autre personne habilitée doit le décider.</Alert>
      )}
      {caseView.status === 'OPEN' && canDecide && !concernsViewer && preview && <DecisionForm caseView={caseView} preview={preview} />}
      {caseView.status === 'OPEN' && canManage && <CancelForm caseView={caseView} />}
    </div>
  );
}
