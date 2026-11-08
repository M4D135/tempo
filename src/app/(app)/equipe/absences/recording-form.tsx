'use client';

import Link from 'next/link';
import { startTransition, useActionState, useEffect, useRef, useState, type FormEvent } from 'react';
import { submittedValues, useRestoreFields, type SubmittedValues } from '@/lib/form-values';
import { Alert, Button, Card } from '@/components/ui';
import { formatDaysFr } from '@/lib/dates';
import { ofPerson } from '@/server/domain/team-recording';
import {
  recordTeamAbsenceAction,
  type RecordTeamAbsenceState,
} from './actions';

const inputClass =
  'w-full h-11 px-3.5 rounded-control border border-line bg-raised text-fg focus:border-primary';

export interface TeamAbsenceFormMember {
  id: string;
  name: string;
  teamNames: string[];
}

export interface TeamAbsenceFormType {
  id: string;
  label: string;
  code: string;
  requiresBalance: boolean;
  /** Constat (maladie, formation) : ni prévenance, ni durée maximale, ni blocage de couverture. */
  observed: boolean;
}

type FormState = RecordTeamAbsenceState & { values?: SubmittedValues };
type DayPart = 'FULL' | 'MORNING' | 'AFTERNOON';

export function TeamAbsenceRecordingForm({
  members,
  leaveTypes,
  hiddenDebitingTypes = 0,
  today,
  initialMember, initialStart, initialEnd,
}: {
  members: TeamAbsenceFormMember[];
  leaveTypes: TeamAbsenceFormType[];
  /** Types qui débitent un solde, masqués faute de droit de pré-validation. */
  hiddenDebitingTypes?: number;
  today: string;
  initialMember?: string; initialStart?: string; initialEnd?: string;
}) {
  // Champs contrôlés : la saisie ne dépend jamais d'une réinitialisation du
  // formulaire par React (défaut critique R4 : Personne, Type et Créneau
  // étaient vidés après « Vérifier », et « Confirmer » échouait en boucle).
  const [targetUserId, setTargetUserId] = useState(initialMember ?? '');
  const [leaveTypeId, setLeaveTypeId] = useState('');
  const [startDate, setStartDate] = useState(initialStart ?? today);
  const [endDate, setEndDate] = useState(initialEnd && initialEnd >= (initialStart ?? today) ? initialEnd : initialStart ?? today);
  const [dayPart, setDayPart] = useState<DayPart>('FULL');
  const [startBoundary, setStartBoundary] = useState<'FULL' | 'AFTERNOON'>('FULL');
  const [endBoundary, setEndBoundary] = useState<'FULL' | 'MORNING'>('FULL');
  const [previewCurrent, setPreviewCurrent] = useState(false);
  const revision = useRef(0);
  const formRef = useRef<HTMLFormElement>(null);
  const successRef = useRef<HTMLDivElement>(null);

  const [state, formAction, pending] = useActionState<FormState, FormData>(async (previous, data) => {
    const submittedRevision = revision.current;
    const result = await recordTeamAbsenceAction(previous, data);
    const unchanged = submittedRevision === revision.current;
    setPreviewCurrent(!!result.preview && unchanged);
    // Constat U4 : après un refus, la saisie soumise est conservée (jamais
    // réécrite si un champ a changé pendant la vérification).
    return result.error && unchanged ? { ...result, values: submittedValues(data) } : result;
  }, {});
  useRestoreFields(formRef, state.values);

  useEffect(() => {
    if (state.ok && state.requestId) successRef.current?.focus();
  }, [state.ok, state.requestId]);

  const sameDay = startDate === endDate;
  const selectedType = leaveTypes.find((type) => type.id === leaveTypeId) ?? null;
  const selectedMember = members.find((member) => member.id === targetUserId) ?? null;
  const preview = previewCurrent ? state.preview : undefined;
  const blocked = !!preview && (preview.blockers.length > 0 || preview.chargedDays <= 0);

  const invalidate = () => {
    revision.current += 1;
    setPreviewCurrent(false);
  };

  const onSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pending) return;
    const data = new FormData(event.currentTarget);
    data.set('intent', previewCurrent ? 'record' : 'preview');
    if (previewCurrent && state.previewKey) data.set('previewKey', state.previewKey);
    // Pas d'action de formulaire React : aucune réinitialisation automatique
    // des champs entre l'aperçu et la confirmation.
    startTransition(() => formAction(data));
  };

  return (
    <Card className="max-w-3xl">
      <form ref={formRef} onChange={invalidate} onSubmit={onSubmit} className="space-y-5" noValidate>
        {state.error && <Alert level="danger">{state.error}</Alert>}
        {state.ok && state.recorded && (
          <div ref={successRef} tabIndex={-1} className="outline-none">
            <Alert level="success" title="Planning mis à jour">
              <span>
                {state.recorded.leaveTypeLabel} {ofPerson(state.recorded.subjectName)}, {state.recorded.range} :{' '}
                {formatDaysFr(state.recorded.chargedDays)} enregistré{state.recorded.chargedDays >= 2 ? 's' : ''} directement
                {state.recorded.debitsBalance ? ` et décompté${state.recorded.chargedDays >= 2 ? 's' : ''} du solde` : ''}, sans pré-validation.
                Une notification lui a été envoyée.
              </span>{' '}
              {state.requestId && (
                <Link
                  href={`/validations/${state.requestId}`}
                  className="font-medium underline underline-offset-2"
                >
                  Voir ou annuler la saisie
                </Link>
              )}
            </Alert>
          </div>
        )}
        {state.ok && state.warnings?.map((warning) => (
          <Alert key={warning} level="warning" title="Point de vigilance">{warning}</Alert>
        ))}
        {state.ok && state.alerts?.map((alert, index) => (
          <Alert
            key={`${alert.code}-${index}`}
            level={alert.level === 'info' ? 'info' : 'warning'}
            title={alert.level === 'block' ? 'Continuité à traiter' : 'Point de vigilance'}
          >
            {alert.message}
          </Alert>
        ))}

        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-1.5">
            <label htmlFor="record-target" className="block text-sm font-medium">
              Personne
            </label>
            <select
              id="record-target"
              name="targetUserId"
              required
              value={targetUserId}
              onChange={(event) => setTargetUserId(event.target.value)}
              className={inputClass}
            >
              <option value="" disabled>Choisir un membre</option>
              {members.map((member) => (
                <option key={member.id} value={member.id}>
                  {member.name}
                  {member.teamNames.length > 0 ? ` — ${member.teamNames.join(', ')}` : ''}
                </option>
              ))}
            </select>
          </div>

          <div className="space-y-1.5">
            <label htmlFor="record-type" className="block text-sm font-medium">
              Type de congé ou d’absence
            </label>
            <select
              id="record-type"
              name="leaveTypeId"
              required
              value={leaveTypeId}
              onChange={(event) => setLeaveTypeId(event.target.value)}
              aria-describedby={hiddenDebitingTypes > 0 ? 'record-type-hint' : undefined}
              className={inputClass}
            >
              <option value="" disabled>Choisir le type</option>
              {leaveTypes.map((leaveType) => (
                <option key={leaveType.id} value={leaveType.id}>
                  {leaveType.label}{leaveType.requiresBalance ? ' — décompté du solde' : ''}
                </option>
              ))}
            </select>
            {hiddenDebitingTypes > 0 && (
              <p id="record-type-hint" className="text-xs text-muted">
                Les congés qui débitent un solde (congés payés, RTT…) demandent le droit de pré-valider : ils ne vous sont pas proposés.
              </p>
            )}
          </div>
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-1.5">
            <label htmlFor="record-start" className="block text-sm font-medium">
              Du
            </label>
            <input
              id="record-start"
              name="startDate"
              type="date"
              required
              value={startDate}
              onChange={(event) => {
                const value = event.target.value;
                setStartDate(value);
                if (endDate < value) setEndDate(value);
              }}
              className={inputClass}
            />
          </div>
          <div className="space-y-1.5">
            <label htmlFor="record-end" className="block text-sm font-medium">
              Au
            </label>
            <input
              id="record-end"
              name="endDate"
              type="date"
              required
              min={startDate}
              value={endDate}
              onChange={(event) => setEndDate(event.target.value)}
              className={inputClass}
            />
          </div>
        </div>

        {sameDay ? (
          <div className="space-y-1.5">
            <label htmlFor="record-day-part" className="block text-sm font-medium">
              Créneau
            </label>
            <select
              id="record-day-part"
              name="dayPart"
              value={dayPart}
              onChange={(event) => setDayPart(event.target.value as DayPart)}
              className={inputClass}
            >
              <option value="FULL">Journée entière</option>
              <option value="MORNING">Matin</option>
              <option value="AFTERNOON">Après-midi</option>
            </select>
          </div>
        ) : (
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <label htmlFor="record-start-boundary" className="block text-sm font-medium">
                Premier jour
              </label>
              <select
                id="record-start-boundary"
                name="startBoundary"
                value={startBoundary}
                onChange={(event) => setStartBoundary(event.target.value as 'FULL' | 'AFTERNOON')}
                className={inputClass}
              >
                <option value="FULL">Dès le matin</option>
                <option value="AFTERNOON">À partir de l’après-midi</option>
              </select>
            </div>
            <div className="space-y-1.5">
              <label htmlFor="record-end-boundary" className="block text-sm font-medium">
                Dernier jour
              </label>
              <select
                id="record-end-boundary"
                name="endBoundary"
                value={endBoundary}
                onChange={(event) => setEndBoundary(event.target.value as 'FULL' | 'MORNING')}
                className={inputClass}
              >
                <option value="FULL">Jusqu’au soir</option>
                <option value="MORNING">Jusqu’à midi</option>
              </select>
            </div>
          </div>
        )}

        {selectedType?.requiresBalance ? (
          <Alert level="info" title="Enregistrement direct">
            Ce congé sera enregistré directement, sans pré-validation, et décompté du solde{' '}
            {selectedMember ? ofPerson(selectedMember.name) : 'de la personne choisie'}. Une notification lui sera envoyée.
          </Alert>
        ) : selectedType ? (
          <Alert level="info" title="Mise à jour du planning">
            Cette saisie met à jour le planning et les alertes de continuité, sans toucher aux soldes. La décision
            définitive et les justificatifs restent gérés dans l’outil officiel RH.
          </Alert>
        ) : (
          <Alert level="info" title="Avant de vérifier">
            Un congé qui débite un solde (congés payés, RTT…) est décompté directement, sans pré-validation ; une absence
            sans solde (maladie, formation…) met seulement le planning à jour.
          </Alert>
        )}

        <div aria-live="polite">
          {preview && (
            <section className="space-y-3 rounded-control border border-line bg-sunken p-4" aria-label="Aperçu avant enregistrement">
              <p className="font-semibold break-words">
                {preview.leaveTypeLabel} {ofPerson(preview.subjectName)} : {formatDaysFr(preview.chargedDays)} décompté{preview.chargedDays >= 2 ? 's' : ''}
              </p>
              {preview.balance ? (
                <p className="text-sm">
                  Solde disponible {ofPerson(preview.subjectName)} : {preview.balance.available.toLocaleString('fr-FR')} j · après enregistrement : {preview.balance.projected.toLocaleString('fr-FR')} j
                </p>
              ) : preview.debitsBalance && preview.sufficient ? (
                <p className="text-sm">Le solde {ofPerson(preview.subjectName)} couvre ce congé.</p>
              ) : null}
              {preview.warnings.map((warning) => <Alert key={warning} level="warning">{warning}</Alert>)}
              {preview.coverageAlerts.map((alert, index) => (
                <Alert key={`${alert.code}-${index}`} level={alert.level === 'info' ? 'info' : 'warning'}>{alert.message}</Alert>
              ))}
              {blocked && (
                <div id="record-blockers">
                  <Alert level="danger" title="Enregistrement impossible">
                    {preview.blockers.length > 1 ? (
                      <ul className="list-disc pl-5 space-y-1">
                        {preview.blockers.map((blocker) => <li key={blocker}>{blocker}</li>)}
                      </ul>
                    ) : preview.blockers[0]}
                  </Alert>
                </div>
              )}
              {!blocked && (
                <p className="text-xs text-muted">
                  La confirmation enregistre directement {preview.debitsBalance ? 'ce congé et le décompte du solde' : 'cette absence'}, sans pré-validation. Les droits, le solde et les alertes sont vérifiés à nouveau.
                </p>
              )}
            </section>
          )}
        </div>

        <Button
          type="submit"
          loading={pending}
          disabled={members.length === 0 || leaveTypes.length === 0 || blocked}
          aria-describedby={blocked ? 'record-blockers' : undefined}
        >
          {preview ? 'Confirmer l’enregistrement' : 'Vérifier avant d’enregistrer'}
        </Button>
      </form>
    </Card>
  );
}
