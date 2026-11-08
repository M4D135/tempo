'use client';

import { useActionState } from 'react';
import { Alert, Button } from '@/components/ui';
import {
  LEAVE_RULE_DAY_UNITS,
  LEAVE_RULE_REGIMES,
  LEAVE_RULE_SUBJECT_KEYS,
  type LeaveRuleDayUnit,
  type LeaveRuleRegime,
  type LeaveRuleSubjectKey,
  type LeaveRules,
} from '@/server/domain/leave-rules';
import { updateLeaveRulesAction, type RulesFormState } from './actions';

const field = 'w-full h-10 px-3 rounded-control border border-line bg-raised';
const subjectLabels: Record<LeaveRuleSubjectKey, string> = {
  sickCarryover: 'Report maladie',
  splitting: 'Fractionnement',
  departureOrder: 'Ordre des départs',
};
const regimeLabels: Record<LeaveRuleRegime, string> = {
  NOT_DEFINED: 'Non défini',
  LEGAL_DEFAULT: 'Dispositions légales supplétives',
  AGREEMENT: 'Accord ou convention applicable',
};
const dayUnitLabels: Record<LeaveRuleDayUnit, string> = {
  UNKNOWN: 'Non défini',
  OUVRABLES: 'Jours ouvrables',
  OUVRES: 'Jours ouvrés',
};

export function RulesForm({ rules, canManage }: { rules: LeaveRules; canManage: boolean }) {
  const [state, action, pending] = useActionState<RulesFormState, FormData>(updateLeaveRulesAction, {});
  const values = state.error ? state.values : undefined;
  const subjectValue = (key: LeaveRuleSubjectKey) => ({
    regime: values?.[`${key}Regime`] ?? rules[key].regime,
    reference: values?.[`${key}Reference`] ?? rules[key].reference ?? '',
  });
  const dayUnitValue = values?.dayUnit ?? rules.dayUnit;
  return (
    <form key={JSON.stringify([state, rules])} action={action} className="space-y-5">
      {state.error && <Alert level="danger">{state.error}</Alert>}
      {state.ok && <Alert level="success">Réglage enregistré.</Alert>}
      {LEAVE_RULE_SUBJECT_KEYS.map((key) => {
        const current = subjectValue(key);
        return (
          <fieldset key={key} className="space-y-3 rounded-control border border-line bg-sunken p-4">
            <legend className="px-1 text-sm font-semibold text-fg">{subjectLabels[key]}</legend>
            <div className="space-y-2">
              {LEAVE_RULE_REGIMES.map((option) => (
                <label key={option} className="flex items-start gap-2 text-sm">
                  <input type="radio" name={`${key}Regime`} value={option} defaultChecked={current.regime === option} disabled={!canManage} />
                  <span>{regimeLabels[option]}</span>
                </label>
              ))}
            </div>
            <label className="block text-sm">
              <span className="block text-muted mb-1">Référence (obligatoire pour un accord)</span>
              <input className={field} name={`${key}Reference`} maxLength={300} defaultValue={current.reference} disabled={!canManage} />
            </label>
          </fieldset>
        );
      })}
      <fieldset className="space-y-3 rounded-control border border-line bg-sunken p-4">
        <legend className="px-1 text-sm font-semibold text-fg">Unité de décompte</legend>
        <div className="space-y-2">
          {LEAVE_RULE_DAY_UNITS.map((option) => (
            <label key={option} className="flex items-start gap-2 text-sm">
              <input type="radio" name="dayUnit" value={option} defaultChecked={dayUnitValue === option} disabled={!canManage} />
              <span>{dayUnitLabels[option]}</span>
            </label>
          ))}
        </div>
      </fieldset>
      <label className="flex items-start gap-2 text-sm text-muted">
        <input type="checkbox" name="confirm" value="on" defaultChecked={values?.confirm === 'on'} disabled={!canManage} className="mt-0.5" />
        <span>Je confirme que l’organisation choisit ces réglages. Tant qu’un sujet est non défini, Tempo ne calcule ni ne crédite rien pour ce sujet.</span>
      </label>
      <Button type="submit" loading={pending} disabled={!canManage}>Enregistrer</Button>
    </form>
  );
}
