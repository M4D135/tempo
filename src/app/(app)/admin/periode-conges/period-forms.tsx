'use client';

import type { LeavePeriodConfig } from '@/server/domain/period';
import { useActionState } from 'react';
import { Alert, Button } from '@/components/ui';
import { updateAccrualPolicyAction, updateLeavePeriodAction, type PeriodFormState } from './actions';

const field = 'w-full h-10 px-3 rounded-control border border-line bg-raised';
const small = 'mt-1 w-full h-9 px-2 rounded-control border border-line bg-raised';

/** Constat U3 et U4 : refus affiché dans la carte, saisie conservée. */
export function LeavePeriodForm({ inactivityProjectionMonths, config, locked, canManage }: { inactivityProjectionMonths: number; config: LeavePeriodConfig; locked: boolean; canManage: boolean }) {
  const [state, action, pending] = useActionState<PeriodFormState, FormData>(updateLeavePeriodAction, {});
  return (
    <form key={JSON.stringify([state, config, inactivityProjectionMonths, locked, canManage])} action={action} className="grid gap-3 sm:grid-cols-2 items-end">
      {state.error && <div className="sm:col-span-2"><Alert level="danger">{state.error}</Alert></div>}
      {state.ok && <div className="sm:col-span-2"><Alert level="success">Réglage enregistré.</Alert></div>}
      <label className="text-sm"><span className="block text-muted mb-1">Mois de début commun</span>
        <select className={field} name="startMonth" disabled={locked || !canManage} defaultValue={locked || !canManage ? config.startMonth : state.values?.startMonth ?? config.startMonth} onChange={(event) => { const checkbox = event.currentTarget.form?.elements.namedItem('confirmPeriodChange'); if (checkbox instanceof HTMLInputElement) checkbox.checked = false; }}>
          {['Janvier', 'Février', 'Mars', 'Avril', 'Mai', 'Juin', 'Juillet', 'Août', 'Septembre', 'Octobre', 'Novembre', 'Décembre'].map((month, index) => <option key={month} value={index + 1}>{month}</option>)}
        </select></label>
      <label className="text-sm"><span className="block text-muted mb-1">Jour de début commun</span>
        <input className={field} name="startDay" type="number" min="1" max="31" readOnly={locked || !canManage} required defaultValue={locked || !canManage ? config.startDay : state.values?.startDay ?? config.startDay} onChange={(event) => { const checkbox = event.currentTarget.form?.elements.namedItem('confirmPeriodChange'); if (checkbox instanceof HTMLInputElement) checkbox.checked = false; }} /></label>
      {(locked || !canManage) && <input type="hidden" name="startMonth" value={config.startMonth} />}
      {locked ? <p className="sm:col-span-2 text-sm text-muted">Des comptes ou clôtures existent : la période est conservée. Un changement demande une migration contrôlée des droits.</p>
        : <label className="sm:col-span-2 flex items-start gap-2 text-sm text-muted"><input type="checkbox" name="confirmPeriodChange" defaultChecked={state.values?.confirmPeriodChange === 'on'} disabled={!canManage} /><span>Je confirme ce début commun à tous les types de congés (CP, RTT et autres), selon les règles applicables à mon organisation. Le 29 février n’est pas possible.</span></label>}

      <label className="text-sm"><span className="block text-muted mb-1">Alerte sans congé (mois)</span>
        <input className={field} name="inactivityProjectionMonths" type="number" min="1" max="12" defaultValue={state.values?.inactivityProjectionMonths ?? inactivityProjectionMonths} /></label>
      <Button type="submit" loading={pending} disabled={!canManage}>Enregistrer</Button>
    </form>
  );
}

export function AccrualPolicyForm({ policy }: { policy: { id: string; label: string; accrualRate: number; validFrom: string; validTo: string } }) {
  const [state, action, pending] = useActionState<PeriodFormState, FormData>(updateAccrualPolicyAction, {});
  const values = state.error ? state.values : undefined;
  return (
    <form action={action} className="py-3 grid gap-2 sm:grid-cols-5 items-end">
      <input type="hidden" name="policyId" value={policy.id} />
      <div className="text-sm font-medium">{policy.label}</div>
      <label className="text-xs text-muted">Jours/mois<input className={small} name="accrualRate" type="number" step="0.5" min="0" defaultValue={values?.accrualRate ?? policy.accrualRate} /></label>
      <label className="text-xs text-muted">Valide depuis<input className={small} name="validFrom" type="date" defaultValue={values?.validFrom ?? policy.validFrom} /></label>
      <label className="text-xs text-muted">Jusqu’au<input className={small} name="validTo" type="date" defaultValue={values?.validTo ?? policy.validTo} /></label>
      <Button type="submit" size="sm" loading={pending}>Mettre à jour</Button>
      <label className="sm:col-span-5 flex items-start gap-2 text-xs text-muted"><input type="checkbox" name="confirmValidity" className="mt-0.5" defaultChecked={values?.confirmValidity === 'on'} /><span>Je confirme une période qui n’inclut pas aujourd’hui.</span></label>
      {state.error && <div className="sm:col-span-5"><Alert level="danger">{state.error}</Alert></div>}
      {state.ok && <div className="sm:col-span-5"><Alert level="success">Politique mise à jour.</Alert></div>}
    </form>
  );
}
