'use client';

// Parcours « Poser un congé » : cinq étapes, simulation en direct.

import { useCallback, useEffect, useMemo, useRef, useState, useTransition } from 'react';
import Link from 'next/link';
import {
  ArrowLeft, ArrowRight, Check, ChevronRight, CircleCheck, Send, TriangleAlert,
} from 'lucide-react';
import { Alert, Button, Card, cn } from '@/components/ui';
import { addDays, formatDayMonthFr, formatDaysFr, formatRangeFr } from '@/lib/dates';
import { normalizeLeaveParts, type LeaveFormPart } from '@/lib/leave-form';
import { backupSuggestionsAction, leaveAlternativesAction, simulateAction, submitLeaveAction } from './actions';
import type { SimulationResult } from '@/server/services/leave-requests';
import type { BackupSuggestion, LeaveAlternative } from '@/server/services/leave-assistance';

export interface WizardLeaveType {
  id: string;
  code: string;
  label: string;
  description: string | null;
  color: string;
  requiresBalance: boolean;
  available: number | null;
  privacyLevel: 'PUBLIC' | 'MASKED' | 'SENSITIVE';
  hints: string[];
}

export interface WizardColleague {
  id: string;
  name: string;
}

export interface WizardInitial {
  requestId?: string;
  leaveTypeId?: string;
  startDate?: string;
  endDate?: string;
  startPart?: 'FULL' | 'MORNING' | 'AFTERNOON';
  endPart?: 'FULL' | 'MORNING' | 'AFTERNOON';
  publicComment?: string;
  privateReason?: string;
  backupUserId?: string;
  handoverNote?: string;
  /** Demande réattribuée par l'ancien offboarding : les textes du partant ne
   * sont pas repris dans le formulaire et restent enregistrés. */
  inheritedTexts?: boolean;
}

const STEPS = ['Type', 'Dates', 'Équipe', 'Détails', 'Récapitulatif'] as const;

export function LeaveWizard({
  today,
  firstName,
  leaveTypes,
  colleagues,
  initial,
  assistanceEnabled = true,
  handoversEnabled = true,
  directApproval = false,
  directInformed,
}: {
  today: string;
  firstName: string;
  leaveTypes: WizardLeaveType[];
  colleagues: WizardColleague[];
  initial?: WizardInitial;
  assistanceEnabled?: boolean;
  handoversEnabled?: boolean;
  /** Exemption de pré-validation (responsable ou mode confiance), relue côté serveur. */
  directApproval?: boolean;
  /** Qui est informé d'un congé enregistré directement. */
  directInformed?: string;
}) {
  const [step, setStep] = useState(0);
  const stepHeading = useRef<HTMLHeadingElement>(null);
  // Seul un vrai changement d'étape déplace le focus : le double montage du
  // mode strict ne doit pas le voler à l'affichage.
  const focusedStep = useRef(step);
  useEffect(() => {
    if (focusedStep.current === step) return;
    focusedStep.current = step;
    stepHeading.current?.focus();
  }, [step]);
  const [typeId, setTypeId] = useState<string | null>(initial?.leaveTypeId ?? null);
  const defaultStart = initial?.startDate ?? addDays(today, 7);
  const defaultEnd = initial?.endDate ?? defaultStart;
  const initialParts = normalizeLeaveParts(
    defaultStart,
    defaultEnd,
    initial?.startPart ?? 'FULL',
    initial?.endPart ?? 'FULL',
  );
  const [startDate, setStartDate] = useState(defaultStart);
  const [endDate, setEndDate] = useState(defaultEnd);
  const [startPart, setStartPart] = useState<LeaveFormPart>(initialParts.startPart);
  const [endPart, setEndPart] = useState<LeaveFormPart>(initialParts.endPart);
  const [publicComment, setPublicComment] = useState(initial?.publicComment ?? '');
  const [privateReason, setPrivateReason] = useState(initial?.privateReason ?? '');
  const [backupUserId, setBackupUserId] = useState(initial?.backupUserId ?? '');
  const [handoverNote, setHandoverNote] = useState(initial?.handoverNote ?? '');

  const [simulationResponse, setSimulationResponse] = useState<SimulationResult | null>(null);
  const [simulationResponseKey, setSimulationResponseKey] = useState<string | null>(null);
  const [simulationError, setSimulationError] = useState<string | null>(null);
  const [simulationErrorKey, setSimulationErrorKey] = useState<string | null>(null);
  const [simPending, startSim] = useTransition();
  const simSeq = useRef(0);

  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitPending, startSubmit] = useTransition();
  // Si la validation de soumission échoue après la création du brouillon,
  // les tentatives suivantes reprennent ce même objet au lieu d'en créer un
  // nouveau à chaque clic.
  const [workingRequestId, setWorkingRequestId] = useState(initial?.requestId);
  const [done, setDone] = useState<{ requestId: string; submitted: boolean; approved?: boolean; approverNames: string[] } | null>(null);
  const [alternativesState, setAlternativesState] = useState<{ key: string; rows: LeaveAlternative[]; error?: string } | null>(null);
  const [alternativesPending, startAlternatives] = useTransition();
  const alternativesSeq = useRef(0);
  const [backupsState, setBackupsState] = useState<{ key: string; rows: BackupSuggestion[]; canView: boolean; truncated: boolean; error?: string } | null>(null);
  const [backupsPending, startBackups] = useTransition();
  const backupsSeq = useRef(0);

  const selectedType = useMemo(() => leaveTypes.find((t) => t.id === typeId) ?? null, [leaveTypes, typeId]);
  const singleDay = startDate === endDate;
  const simulationRequestKey = typeId && startDate && endDate && endDate >= startDate
    ? [typeId, startDate, endDate, startPart, endPart, workingRequestId ?? ''].join('|')
    : null;
  // Un résultat n'est utilisable que pour les paramètres exacts qui l'ont
  // produit. Une ancienne simulation ne peut donc jamais déverrouiller la
  // suite pendant une nouvelle requête ou après l'effacement d'une date.
  const simulation = simulationRequestKey === simulationResponseKey
    ? simulationResponse
    : null;
  const simError = simulationRequestKey === simulationErrorKey
    ? simulationError
    : null;
  const alternatives = alternativesState?.key === simulationRequestKey ? alternativesState : null;
  const backups = backupsState?.key === simulationRequestKey ? backupsState : null;
  const colleagueOptions = [...new Map([
    ...(backups?.rows ?? []), ...colleagues,
  ].map((colleague) => [colleague.id, colleague])).values()];
  const selectedBackup = backups?.rows.find((colleague) => colleague.id === backupUserId);

  const findAlternatives = () => {
    if (!typeId || !simulationRequestKey) return;
    const key = simulationRequestKey;
    const seq = ++alternativesSeq.current;
    startAlternatives(async () => {
      try {
        const response = await leaveAlternativesAction({
          leaveTypeId: typeId, startDate, endDate, startPart, endPart, excludeRequestId: workingRequestId,
        });
        if (seq !== alternativesSeq.current) return;
        setAlternativesState(response.ok ? { key, rows: response.result } : { key, rows: [], error: response.error });
      } catch {
        if (seq !== alternativesSeq.current) return;
        setAlternativesState({ key, rows: [], error: 'La recherche est indisponible. Réessayez dans un instant.' });
      }
    });
  };

  const loadBackups = useCallback(() => {
    if (!assistanceEnabled || !handoversEnabled || !typeId || !simulationRequestKey || step !== 3) return;
    const key = simulationRequestKey;
    const seq = ++backupsSeq.current;
    startBackups(async () => {
      try {
        const response = await backupSuggestionsAction({
          leaveTypeId: typeId, startDate, endDate, startPart, endPart, excludeRequestId: workingRequestId,
        });
        if (seq !== backupsSeq.current) return;
        setBackupsState(response.ok ? { key, rows: response.result.colleagues, canView: response.result.canView, truncated: response.result.truncated }
          : { key, rows: [], canView: false, truncated: false, error: response.error });
      } catch {
        if (seq !== backupsSeq.current) return;
        setBackupsState({ key, rows: [], canView: false, truncated: false, error: 'La disponibilité des relais est momentanément indisponible.' });
      }
    });
  }, [typeId, simulationRequestKey, startDate, endDate, startPart, endPart, workingRequestId, step, assistanceEnabled, handoversEnabled]);

  useEffect(() => {
    const timer = setTimeout(loadBackups, 250);
    return () => clearTimeout(timer);
  }, [loadBackups]);

  // La demi-journée d'une journée unique se pilote avec un seul contrôle.
  const setSingleDayPart = (part: 'FULL' | 'MORNING' | 'AFTERNOON') => {
    setStartPart(part);
    setEndPart(part);
  };

  const changeStartDate = (nextStart: string) => {
    if (!nextStart) {
      setStartDate(nextStart);
      return;
    }

    const wasSingleDay = startDate === endDate;
    const nextEnd = endDate < nextStart ? nextStart : endDate;
    const rawStartPart = wasSingleDay && nextStart < endDate ? 'FULL' : startPart;
    const rawEndPart = endPart;
    const preferredSinglePart = nextStart === nextEnd
      ? (endDate < nextStart ? startPart : endPart)
      : undefined;
    const parts = normalizeLeaveParts(
      nextStart,
      nextEnd,
      rawStartPart,
      rawEndPart,
      preferredSinglePart,
    );

    setStartDate(nextStart);
    setEndDate(nextEnd);
    setStartPart(parts.startPart);
    setEndPart(parts.endPart);
  };

  const changeEndDate = (nextEnd: string) => {
    if (!nextEnd) {
      setEndDate(nextEnd);
      return;
    }

    const wasSingleDay = startDate === endDate;
    const rawEndPart = wasSingleDay && nextEnd > startDate ? 'FULL' : endPart;
    const preferredSinglePart = nextEnd === startDate ? startPart : undefined;
    const parts = normalizeLeaveParts(
      startDate,
      nextEnd,
      startPart,
      rawEndPart,
      preferredSinglePart,
    );

    setEndDate(nextEnd);
    setStartPart(parts.startPart);
    setEndPart(parts.endPart);
  };

  const runSimulation = useCallback(() => {
    if (!typeId || !startDate || !endDate || endDate < startDate || !simulationRequestKey) return;
    const seq = ++simSeq.current;
    startSim(async () => {
      try {
        const res = await simulateAction({
          leaveTypeId: typeId, startDate, endDate, startPart, endPart,
          excludeRequestId: workingRequestId,
        });
        if (seq !== simSeq.current) return;
        if (res.ok) {
          setSimulationResponse(res.result);
          setSimulationResponseKey(simulationRequestKey);
          setSimulationError(null);
          setSimulationErrorKey(null);
        } else {
          setSimulationResponse(null);
          setSimulationResponseKey(simulationRequestKey);
          setSimulationError(res.error);
          setSimulationErrorKey(simulationRequestKey);
        }
      } catch {
        if (seq !== simSeq.current) return;
        setSimulationResponse(null);
        setSimulationResponseKey(simulationRequestKey);
        setSimulationError('La simulation est momentanément indisponible. Réessayez dans un instant.');
        setSimulationErrorKey(simulationRequestKey);
      }
    });
  }, [typeId, startDate, endDate, startPart, endPart, workingRequestId, simulationRequestKey]);

  useEffect(() => {
    const t = setTimeout(runSimulation, 250);
    return () => clearTimeout(t);
  }, [runSimulation]);

  const submit = (asDraft: boolean) => {
    if (!typeId) return;
    setSubmitError(null);
    startSubmit(async () => {
      try {
        const res = await submitLeaveAction({
          leaveTypeId: typeId, startDate, endDate, startPart, endPart,
          publicComment: publicComment || undefined,
          privateReason: privateReason || undefined,
          backupUserId: backupUserId || undefined,
          handoverNote: handoverNote || undefined,
          asDraft,
          requestId: workingRequestId,
        });
        if (res.ok) {
          setWorkingRequestId(res.requestId);
          setDone({ requestId: res.requestId, submitted: res.submitted, approved: res.approved, approverNames: res.approverNames });
        } else {
          if (res.requestId) setWorkingRequestId(res.requestId);
          setSubmitError(res.error);
        }
      } catch {
        setSubmitError('L’enregistrement est momentanément indisponible. Réessayez dans un instant.');
      }
    });
  };

  if (done) {
    return (
      <SuccessScreen
        done={done}
        firstName={firstName}
        range={formatRangeFr(startDate, endDate)}
        coverage={simulation?.coverage ?? null}
      />
    );
  }

  const blocked = simulation?.coverage.blocked ?? false;
  const canNext =
    step === 0 ? !!typeId
    : step === 1 ? !!simulation && !simError && !simPending && simulation.duration.chargedDays > 0
    : true;

  return (
    <div className="max-w-3xl mx-auto space-y-5">
      {/* Fil d'étapes */}
      <ol className="flex items-center gap-1.5 text-xs font-medium overflow-x-auto pb-1 -mx-1 px-1 [scrollbar-width:none]" aria-label="Étapes">
        {STEPS.map((label, i) => (
          <li key={label} className="flex items-center gap-1.5">
            {i > 0 && <ChevronRight className="h-3 w-3 text-faint" aria-hidden />}
            <button
              type="button"
              disabled={i > step}
              onClick={() => setStep(i)}
              aria-current={i === step ? 'step' : undefined}
              className={cn(
                'flex items-center gap-1.5 px-2.5 h-7 rounded-full',
                i === step ? 'bg-primary-soft text-primary-ink ring-1 ring-primary/15'
                : i < step ? 'text-success hover:bg-sunken'
                : 'text-faint',
              )}
            >
              {i < step && <Check className="h-3 w-3" aria-hidden />}
              {label}
            </button>
          </li>
        ))}
      </ol>
      {directApproval && (
        simulation?.extraApprovalCircuit ? (
          <Alert level="info" title="Pré-validation supplémentaire">
            Au-delà du seuil de cette politique, votre congé ne sera pas enregistré directement : il suivra le circuit de validation, comme toute autre demande.
          </Alert>
        ) : (
          <Alert level="info" title="Sans pré-validation">
            Votre congé sera enregistré directement, sans pré-validation.{directInformed ? ` ${directInformed}` : ''} Les contrôles de solde, de prévenance, de durée et de couverture s’appliquent comme pour toute demande.
          </Alert>
        )
      )}
      {/* Constat U8 : à chaque étape, le focus va au titre de l’étape. */}
      <h2 ref={stepHeading} tabIndex={-1} className="sr-only">Étape {step + 1} sur {STEPS.length} : {STEPS[step]}</h2>

      {/* Étape 1 : type */}
      {step === 0 && (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 fade-up" role="radiogroup" aria-label="Type d’absence">
          {leaveTypes.map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => { setTypeId(t.id); setStep(1); }}
              role="radio"
              aria-checked={typeId === t.id}
              className={cn(
                'press text-left p-4 rounded-card border bg-raised shadow-card',
                typeId === t.id ? 'border-primary ring-2 ring-primary/25' : 'border-line hover:border-line-strong',
              )}
            >
              <div className="flex items-center gap-3">
                <span className="h-9 w-9 rounded-control shrink-0" style={{ backgroundColor: `color-mix(in srgb, ${t.color} 18%, transparent)` }} aria-hidden>
                  <span className="flex h-full items-center justify-center text-sm font-bold" style={{ color: t.color }}>
                    {t.code.slice(0, 2)}
                  </span>
                </span>
                <div className="min-w-0 flex-1">
                  <p className="font-medium">{t.label}</p>
                  {t.requiresBalance && t.available !== null && (
                    <p className="text-xs text-muted tabular">{t.available.toLocaleString('fr-FR')} j disponibles</p>
                  )}
                </div>
              </div>
            </button>
          ))}
        </div>
      )}

      {/* Étape 2 : dates */}
      {step === 1 && selectedType && (
        <Card className="p-5 space-y-5 fade-up">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="space-y-1.5">
              <label htmlFor="start" className="block text-sm font-medium">Premier jour</label>
              <input
                id="start" type="date" value={startDate}
                onChange={(e) => changeStartDate(e.target.value)}
                className="w-full h-11 px-3.5 rounded-control border border-line bg-raised text-fg"
              />
            </div>
            <div className="space-y-1.5">
              <label htmlFor="end" className="block text-sm font-medium">Dernier jour</label>
              <input
                id="end" type="date" value={endDate} min={startDate}
                onChange={(e) => changeEndDate(e.target.value)}
                className="w-full h-11 px-3.5 rounded-control border border-line bg-raised text-fg"
              />
            </div>
          </div>

          {singleDay ? (
            <fieldset>
              <legend className="text-sm font-medium mb-2">Durée sur la journée</legend>
              <div className="inline-flex rounded-control border border-line bg-sunken p-0.5" role="group">
                {([['FULL', 'Journée'], ['MORNING', 'Matin'], ['AFTERNOON', 'Après-midi']] as const).map(([v, label]) => (
                  <button
                    key={v} type="button" onClick={() => setSingleDayPart(v)}
                    aria-pressed={startPart === v}
                    className={cn(
                      'h-9 px-4 rounded-[9px] text-sm font-medium',
                      startPart === v ? 'bg-raised shadow-card text-fg' : 'text-muted',
                    )}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </fieldset>
          ) : (
            <div className="flex flex-wrap gap-x-6 gap-y-2">
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={startPart === 'AFTERNOON'}
                  onChange={(e) => setStartPart(e.target.checked ? 'AFTERNOON' : 'FULL')}
                  className="h-4 w-4 rounded accent-[var(--primary)]"
                />
                Je commence l’après-midi du premier jour
              </label>
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={endPart === 'MORNING'}
                  onChange={(e) => setEndPart(e.target.checked ? 'MORNING' : 'FULL')}
                  className="h-4 w-4 rounded accent-[var(--primary)]"
                />
                Je reviens l’après-midi du dernier jour
              </label>
            </div>
          )}

          {/* Aperçu en direct */}
          <div aria-live="polite">
            {simError && <Alert level="danger">{simError}</Alert>}
            {simulation && !simError && (
              <div className={cn('rounded-card border border-line bg-sunken/50 p-4 space-y-2', simPending && 'opacity-60')}>
                <p className="font-medium tabular">
                  {formatDaysFr(simulation.duration.chargedDays)} décompté{simulation.duration.chargedDays >= 2 ? 's' : ''}
                  <span className="text-muted font-normal">
                    {' '}· {simulation.duration.calendarDays} jour{simulation.duration.calendarDays > 1 ? 's' : ''} calendaire{simulation.duration.calendarDays > 1 ? 's' : ''}
                  </span>
                </p>
                <ul className="text-sm text-muted space-y-0.5">
                  {simulation.duration.holidaysSkipped.length > 0 && (
                    <li>🎉 {simulation.duration.holidaysSkipped.length} jour{simulation.duration.holidaysSkipped.length > 1 ? 's' : ''} férié{simulation.duration.holidaysSkipped.length > 1 ? 's' : ''} non décompté{simulation.duration.holidaysSkipped.length > 1 ? 's' : ''}</li>
                  )}
                  {simulation.duration.nonWorkingSkipped > 0 && (
                    <li>{simulation.duration.nonWorkingSkipped} jour{simulation.duration.nonWorkingSkipped > 1 ? 's' : ''} non travaillé{simulation.duration.nonWorkingSkipped > 1 ? 's' : ''} non décompté{simulation.duration.nonWorkingSkipped > 1 ? 's' : ''}</li>
                  )}
                  {simulation.perYear.length > 1 && (
                    <li>
                      Réparti sur plusieurs exercices (année de début) :{' '}
                      {simulation.perYear.map((y) => `${y.quantity.toLocaleString('fr-FR')} j en ${y.year}`).join(' · ')}
                    </li>
                  )}
                </ul>
                {simulation.balance && (
                  <p className={cn('text-sm font-medium tabular', simulation.balance.sufficient ? 'text-success' : 'text-danger')}>
                    {simulation.balance.sufficient
                      ? `Il vous restera ${simulation.balance.projected.toLocaleString('fr-FR')} jour${simulation.balance.projected >= 2 ? 's' : ''}.`
                      : simulation.balance.message ?? 'Solde insuffisant.'}
                  </p>
                )}
                {simulation.policyNotices.map((n) => (
                  <p key={n} className="text-sm text-warning flex items-start gap-1.5">
                    <TriangleAlert className="h-4 w-4 mt-0.5 shrink-0" aria-hidden /> {n}
                  </p>
                ))}
                {simulation.duration.chargedDays === 0 && (
                  <p className="text-sm text-warning">Cette période ne contient aucun jour travaillé.</p>
                )}
              </div>
            )}
          </div>
        </Card>
      )}

      {/* Étape 3 : impact équipe */}
      {step === 2 && (
        <Card className="p-5 space-y-4 fade-up">
          <h2 className="font-medium">Impact sur l’équipe</h2>
          {simulation ? (
            <div className="space-y-2.5">
              {simulation.coverage.alerts.map((a, i) => (
                <Alert key={i} level={a.level === 'block' ? 'danger' : a.level === 'warn' ? 'warning' : 'info'}>
                  {a.code === 'coverage_ok' ? a.message : `Attention : ${a.message}`}
                </Alert>
              ))}
              {simulation.coverage.worst?.absentNames.length ? (
                <Alert level="warning">
                  Attention : {simulation.coverage.worst.absentNames.join(', ')}{' '}
                  {simulation.coverage.worst.absentNames.length > 1 ? 'ont' : 'a'} déjà une absence prévue
                  sur le créneau le plus tendu de cette période.
                </Alert>
              ) : null}
              {simulation.coverage.worst && (
                <p className="text-sm text-muted">
                  Au plus bas, l’équipe comptera {simulation.coverage.worst.available} personne{simulation.coverage.worst.available > 1 ? 's' : ''} disponible{simulation.coverage.worst.available > 1 ? 's' : ''} sur{' '}
                  {simulation.coverage.worst.scheduled}.
                </p>
              )}
              {blocked && (
                <p className="text-sm text-danger font-medium">
                  Une règle bloquante empêche cette demande — ajustez les dates ou contactez votre manager.
                </p>
              )}
              {assistanceEnabled && <div className="border-t border-line pt-4 space-y-3">
                <Button variant="secondary" onClick={findAlternatives} loading={alternativesPending} disabled={simPending}>
                  Chercher d’autres dates
                </Button>
                <p className="text-xs text-muted">Dans les deux semaines autour de votre choix, avec le même décompte et sans alerte de couverture. Vous gardez la main sur les dates.</p>
                {alternatives?.error && <Alert level="warning">{alternatives.error}</Alert>}
                {alternatives && !alternatives.error && alternatives.rows.length === 0 && (
                  <p role="status" className="text-sm text-muted">Aucune période équivalente sans alerte n’a été trouvée à proximité. Essayez une autre durée ou échangez avec votre responsable.</p>
                )}
                {alternatives?.rows.map((range) => (
                  <div key={`${range.startDate}-${range.endDate}`} className="rounded-control border border-line p-3 flex flex-wrap items-center justify-between gap-3">
                    <div className="text-sm">
                      <p className="font-medium">{formatRangeFr(range.startDate, range.endDate)}</p>
                      <p className="text-muted">{formatDaysFr(range.chargedDays)} décompté{range.chargedDays > 1 ? 's' : ''} · aucune alerte de couverture</p>
                    </div>
                    <Button variant="secondary" size="sm" onClick={() => {
                      setStartDate(range.startDate); setEndDate(range.endDate);
                      setStartPart(range.startPart); setEndPart(range.endPart); setStep(1);
                    }}>Choisir ces dates</Button>
                  </div>
                ))}
              </div>}
            </div>
          ) : (
            <p className="text-sm text-muted">Sélectionnez d’abord des dates valides.</p>
          )}
        </Card>
      )}

      {/* Étape 4 : détails */}
      {step === 3 && selectedType && (
        <Card className="p-5 space-y-4 fade-up">
          {initial?.inheritedTexts && (
            <Alert level="info">
              Cette demande vous a été transférée au départ d’une autre personne. Son commentaire, son motif privé et ses consignes de relais ne sont pas repris ici : ils restent enregistrés. Un commentaire ou une consigne saisis ici remplacent les siens ; son motif privé ne peut pas être remplacé.
            </Alert>
          )}
          <div className="space-y-1.5">
            <label htmlFor="comment" className="block text-sm font-medium">
              Commentaire pour le responsable{' '}
              <span className="text-faint font-normal">(facultatif)</span>
            </label>
            <textarea
              id="comment" rows={2} maxLength={2000} value={publicComment}
              onChange={(e) => setPublicComment(e.target.value)}
              placeholder="Un contexte utile pour organiser l’équipe…"
              className="w-full px-3.5 py-2.5 rounded-control border border-line bg-raised placeholder:text-faint"
            />
          </div>
          {selectedType.privacyLevel !== 'PUBLIC' && !initial?.inheritedTexts && (
            <div className="space-y-1.5">
              <label htmlFor="private" className="block text-sm font-medium">
                Motif privé <span className="text-faint font-normal">(facultatif · visible de vous et des personnes autorisées)</span>
              </label>
              <textarea
                id="private" rows={2} maxLength={2000} value={privateReason}
                onChange={(e) => setPrivateReason(e.target.value)}
                className="w-full px-3.5 py-2.5 rounded-control border border-line bg-raised"
              />
            </div>
          )}
          {handoversEnabled && <div className="space-y-1.5">
            <label htmlFor="backup" className="block text-sm font-medium">
              Personne de relais <span className="text-faint font-normal">(facultatif)</span>
            </label>
            <select
              id="backup" value={backupUserId}
              onChange={(e) => setBackupUserId(e.target.value)}
              className="w-full h-11 px-3.5 rounded-control border border-line bg-raised"
            >
              <option value="">— Aucun relais désigné —</option>
              {colleagueOptions.map((c) => {
                const availability = backups?.rows.find((row) => row.id === c.id);
                const label = availability && !availability.availabilityKnown ? ' — calendrier à configurer' : availability?.total ? availability.available === availability.total
                  ? ' — disponible sur toute la période' : ` — ${availability.available}/${availability.total} demi-journées disponibles` : '';
                return <option key={c.id} value={c.id}>{c.name}{label}</option>;
              })}
            </select>
            {backupsPending && <p role="status" className="text-xs text-muted">Vérification des disponibilités…</p>}
            {backups?.error && <Alert level="warning">{backups.error} <button type="button" className="underline" onClick={loadBackups}>Réessayer</button></Alert>}
            {backups && !backups.error && !backups.canView && <p className="text-xs text-muted">Vos droits ne permettent pas de consulter la disponibilité des collègues.</p>}
            {backups?.truncated && <p className="text-xs text-muted">Les 100 premiers collègues du périmètre sont vérifiés.</p>}
            {selectedBackup && !selectedBackup.availabilityKnown && <Alert level="warning">Le calendrier de ce relais n’est pas configuré sans ambiguïté. Sa disponibilité doit être confirmée auprès de lui.</Alert>}
            {selectedBackup && selectedBackup.total > 0 && selectedBackup.available === selectedBackup.total && (
              <p role="status" className="text-sm text-success">Ce relais est disponible sur les demi-journées de votre absence.</p>
            )}
            {selectedBackup && (selectedBackup.unavailable > 0 || selectedBackup.tentative > 0) && (
              <Alert level="warning">
                <p>Ce relais n’est pas assuré sur {selectedBackup.unavailable + selectedBackup.tentative} demi-journée(s). Vérifiez la passation avec lui ; vous pouvez conserver ce choix.</p>
                <ul className="mt-2 list-disc pl-5">
                  {selectedBackup.conflicts.map((conflict) => <li key={`${conflict.date}-${conflict.half}`}>
                    {formatDayMonthFr(conflict.date)} {conflict.half === 'MORNING' ? 'matin' : 'après-midi'} : {conflict.tentative ? 'disponibilité à confirmer' : 'indisponible ou hors rattachement'}
                  </li>)}
                </ul>
                {selectedBackup.unavailable + selectedBackup.tentative > selectedBackup.conflicts.length && <p className="mt-1">Les six premiers créneaux sont affichés.</p>}
              </Alert>
            )}
            {assistanceEnabled && <p className="text-xs text-muted">Disponibilités indicatives dans vos équipes, susceptibles d’évoluer. Aucun motif d’absence n’est affiché.</p>}
          </div>}
          {handoversEnabled && (backupUserId || handoverNote || (simulation?.duration.chargedDays ?? 0) >= 5) && (
            <div className="space-y-1.5">
              <label htmlFor="handover" className="block text-sm font-medium">
                Note de passation <span className="text-faint font-normal">(facultative)</span>
              </label>
              <textarea
                id="handover" rows={3} maxLength={2000} value={handoverNote}
                onChange={(e) => setHandoverNote(e.target.value)}
                placeholder={'Tickets urgents réassignés ?\nAstreinte transférée ?\nContacts clés informés ?'}
                className="w-full px-3.5 py-2.5 rounded-control border border-line bg-raised placeholder:text-faint"
              />
              <p className="text-xs text-muted">2 000 caractères maximum. Cette note sera partagée avec votre relais quand vous demanderez sa confirmation depuis le détail de la demande.</p>
            </div>
          )}
        </Card>
      )}

      {/* Étape 5 : récapitulatif */}
      {step === 4 && selectedType && simulation && (
        <Card className="p-5 space-y-4 fade-up">
          <h2 className="font-medium">Récapitulatif</h2>
          <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-2.5 text-sm">
            <div className="flex justify-between sm:block">
              <dt className="text-muted">Type</dt>
              <dd className="font-medium">{selectedType.label}</dd>
            </div>
            <div className="flex justify-between sm:block">
              <dt className="text-muted">Période</dt>
              <dd className="font-medium first-letter:uppercase">{formatRangeFr(startDate, endDate)}</dd>
            </div>
            <div className="flex justify-between sm:block">
              <dt className="text-muted">Quantité décomptée</dt>
              <dd className="font-medium tabular">{formatDaysFr(simulation.duration.chargedDays)}</dd>
            </div>
            {simulation.balance && (
              <div className="flex justify-between sm:block">
                <dt className="text-muted">{directApproval ? 'Solde après enregistrement' : 'Solde après pré-validation'}</dt>
                <dd className="font-medium tabular">{simulation.balance.projected.toLocaleString('fr-FR')} j</dd>
              </div>
            )}
            {backupUserId && (
              <div className="flex justify-between sm:block">
                <dt className="text-muted">Relais</dt>
                <dd className="font-medium">{colleagueOptions.find((c) => c.id === backupUserId)?.name}</dd>
              </div>
            )}
          </dl>
          {simulation.coverage.alerts
            .filter((a) => a.level !== 'info')
            .map((a, i) => (
              <Alert key={i} level={a.level === 'block' ? 'danger' : 'warning'}>
                Attention : {a.message}
              </Alert>
            ))}
          {simulation.coverage.worst?.absentNames.length ? (
            <Alert level="warning">
              Attention : {simulation.coverage.worst.absentNames.join(', ')}{' '}
              {simulation.coverage.worst.absentNames.length > 1 ? 'ont' : 'a'} déjà une absence prévue
              sur le créneau le plus tendu de cette période.
            </Alert>
          ) : null}
          {submitError && <Alert level="danger">{submitError}</Alert>}
          <div className="flex flex-col sm:flex-row gap-2.5 pt-1">
            <Button size="lg" onClick={() => submit(false)} loading={submitPending} disabled={blocked} className="sm:flex-1">
              <Send className="h-4 w-4" aria-hidden />
              {directApproval && !simulation?.extraApprovalCircuit ? 'Enregistrer directement' : 'Envoyer en pré-validation'}
            </Button>
            <Button size="lg" variant="secondary" onClick={() => submit(true)} loading={submitPending}>
              Enregistrer comme brouillon
            </Button>
          </div>
        </Card>
      )}

      {/* Navigation bas de page */}
      {step < 4 && (
        <div className="flex justify-between items-center">
          {step > 0 ? (
            <Button variant="ghost" onClick={() => setStep((s) => s - 1)}>
              <ArrowLeft className="h-4 w-4" aria-hidden /> Retour
            </Button>
          ) : <span />}
          <div className="flex items-center gap-3">
            {step === 1 && simPending && (
              <span className="text-sm text-muted inline-flex items-center gap-2" role="status">
                <svg className="animate-spin h-3.5 w-3.5" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" aria-hidden>
                  <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                  <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
                </svg>
                Vérification des dates…
              </span>
            )}
            <Button onClick={() => setStep((s) => s + 1)} disabled={!canNext || submitPending}>
              Continuer <ArrowRight className="h-4 w-4" aria-hidden />
            </Button>
          </div>
        </div>
      )}
      {step >= 1 && step < 4 && (
        <div className="border-t border-line pt-4 space-y-2">
          {submitError && <Alert level="danger">{submitError}</Alert>}
          <Button variant="secondary" onClick={() => submit(true)} loading={submitPending} disabled={!simulation || simPending}>
            Enregistrer et reprendre plus tard
          </Button>
          <p className="text-xs text-muted">Les dates et les informations déjà saisies restent dans un brouillon privé. Aucun congé n’est soumis.</p>
        </div>
      )}
    </div>
  );
}

function SuccessScreen({
  done, firstName, range, coverage,
}: {
  done: { requestId: string; submitted: boolean; approved?: boolean; approverNames: string[] };
  firstName: string;
  range: string;
  coverage: SimulationResult['coverage'] | null;
}) {
  const absentNames = coverage?.worst?.absentNames ?? [];
  const warning = coverage?.alerts.find((alert) => alert.level !== 'info');
  const attention = absentNames.length > 0
    ? `${absentNames.join(', ')} ${absentNames.length > 1 ? 'ont' : 'a'} déjà une absence prévue sur le créneau le plus tendu de cette période.`
    : warning?.message;

  return (
    <div className="max-w-md mx-auto text-center py-14 space-y-4 fade-up">
      <div className="mx-auto h-20 w-20 rounded-full bg-success-soft text-success flex items-center justify-center pop-check">
        <CircleCheck className="h-10 w-10" aria-hidden />
      </div>
      <h1 className="text-2xl font-semibold tracking-tight">
        {done.submitted ? `OK ${firstName}, c’est noté.` : 'Brouillon enregistré'}
      </h1>
      <p className="text-muted first-letter:uppercase">
        {done.submitted
          ? done.approved
            ? `${range} — votre congé est enregistré directement, sans pré-validation.`
            : done.approverNames.length > 0
            ? `${range} — ${done.approverNames[0]} va la pré-valider.`
            : `${range} — elle attend une pré-validation.`
          : `${range} — vous pourrez la reprendre à tout moment.`}
      </p>
      {done.submitted && attention && (
        <Alert level="warning">
          Attention : {attention}
        </Alert>
      )}
      <div className="flex justify-center gap-3 pt-2">
        <Link
          href={`/demandes/${done.requestId}`}
          className="press inline-flex h-11 px-5 rounded-control bg-primary text-primary-fg text-sm font-medium items-center gap-2"
        >
          Voir la demande
        </Link>
        <Link
          href="/accueil"
          className="press inline-flex h-11 px-5 rounded-control border border-line bg-raised text-sm font-medium items-center"
        >
          Retour à l’accueil
        </Link>
      </div>
    </div>
  );
}
