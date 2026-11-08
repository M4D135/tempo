'use client';

import { useActionState, useEffect, useRef, useState, useTransition } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Check, Clock3, RefreshCw } from 'lucide-react';
import { Alert, Button, Card } from '@/components/ui';
import { formatLongFr, formatMediumFr, formatShortFr } from '@/lib/dates';
import type { CurrentAttendanceClock } from '@/server/services/attendance';
import type { AttendanceFormState } from './actions';
import { AttendanceMetric, attendanceDuration, attendanceIcons, attendanceInstant, attendanceLabels } from './attendance-display';
import { createClockSubmission, type ClockAction } from './clock-submission';
import { serverReachable } from '@/lib/server-reachable';

const clockStates = {
  OUTSIDE: { label: 'Hors service', detail: 'Votre prochaine entrée démarrera un service.', className: 'bg-sunken text-muted' },
  WORKING: { label: 'En service', detail: 'Vous pouvez commencer une pause ou terminer votre service.', className: 'bg-success-soft text-success' },
  BREAK: { label: 'En pause', detail: 'Reprenez votre service ou enregistrez votre sortie.', className: 'bg-warning-soft text-warning' },
};

function LiveClockMetrics({ clock }: { clock: CurrentAttendanceClock }) {
  const [elapsed, setElapsed] = useState(0);
  useEffect(() => {
    const started = performance.now();
    const timer = window.setInterval(() => setElapsed(performance.now() - started), 15_000);
    return () => window.clearInterval(timer);
  }, []);
  // Affichage estimé uniquement. Le serveur reste l’autorité ; arrêter l’estimation
  // après une minute si l’actualisation échoue ou si un autre onglet a pointé.
  const estimated = Math.min(elapsed, 60_000);
  const worked = clock.workedMilliseconds + (clock.state === 'WORKING' ? estimated : 0);
  const pauses = clock.breakMilliseconds + (clock.state === 'BREAK' ? estimated : 0);
  return <>
    <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
      <div className="col-span-2 sm:col-span-1"><AttendanceMetric emphasis label="Temps travaillé" value={attendanceDuration(worked / 60_000)} detail={clock.state === 'OUTSIDE' ? 'Enregistré pour la journée' : 'Provisoire · service ouvert'} /></div>
      <AttendanceMetric label="Pauses" value={attendanceDuration(pauses / 60_000)} detail={clock.state === 'BREAK' ? 'Provisoire · pause en cours' : 'Pauses enregistrées'} />
      <AttendanceMetric label="Durée prévue" value={clock.expected.expectedMinutes === null ? 'Non publiée' : attendanceDuration(clock.expected.expectedMinutes)} detail="Planning publié, absences déduites" />
    </div>
    {elapsed >= 90_000 && <p role="status" className="text-sm text-warning">La dernière lecture date de plus d’une minute. Actualisez pour vérifier votre état ; les durées estimées sont arrêtées.</p>}
  </>;
}

export function PersonalClock({ clock, initialEventId, action, viewedDate }: {
  clock: CurrentAttendanceClock; initialEventId: string; action: ClockAction; viewedDate: string;
}) {
  const router = useRouter();
  const [refreshing, startRefresh] = useTransition();
  const [eventId, setEventId] = useState(initialEventId);
  const [uncertain, setUncertain] = useState(false);
  const submission = useRef(createClockSubmission());
  const [result, submit, pending] = useActionState(async (previous: AttendanceFormState, data: FormData) => {
    const response = await submission.current.submit(action, previous, data);
    setUncertain(response.uncertain);
    if (response.renewEventId) setEventId(crypto.randomUUID());
    return response.state;
  }, {});

  const refresh = () => startRefresh(() => router.refresh());
  useEffect(() => {
    if (pending || uncertain) return;
    const update = () => {
      // Ne pas remplacer les sources d’une proposition pendant sa saisie.
      if (document.visibilityState !== 'visible' || document.querySelector('#correction details[open]')) return;
      // Constat U2 : hors connexion, la badgeuse reste affichée (son
      // avertissement de lecture ancienne apparaît) au lieu d’être remplacée.
      void serverReachable().then((reachable) => { if (reachable) router.refresh(); });
    };
    const timer = window.setInterval(update, 60_000);
    window.addEventListener('focus', update);
    return () => { window.clearInterval(timer); window.removeEventListener('focus', update); };
  }, [router, pending, uncertain]);

  const state = clock.openInOtherTeam
    ? { label: 'Service dans une autre équipe', detail: '', className: 'bg-info-soft text-info' }
    : clockStates[clock.state];
  const recorded = result.recorded;
  return <Card aria-label="Ma badgeuse" className="space-y-5 overflow-hidden border-primary/20 border-t-4 border-t-primary">
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div className="min-w-0 space-y-2">
        <p className="flex items-center gap-2 text-xs font-semibold uppercase tracking-widest text-primary-ink"><Clock3 className="h-4 w-4" aria-hidden />Pointer maintenant</p>
        <h2 className="text-2xl font-semibold tracking-tight">{clock.teamName}</h2>
        <span className={`inline-flex items-center gap-2 rounded-full px-3 py-1.5 text-sm font-semibold ${state.className}`}>
          <span aria-hidden className="h-2 w-2 rounded-full bg-current" />{state.label}
        </span>
      </div>
      <Button variant="ghost" size="sm" type="button" onClick={refresh} disabled={refreshing || pending} aria-label="Actualiser ma badgeuse">
        <RefreshCw aria-hidden className={`h-4 w-4 ${refreshing ? 'animate-spin' : ''}`} /><span className="hidden sm:inline">Actualiser</span>
      </Button>
    </div>
    <div className="space-y-1 text-sm">
      <p>Journée de service : <strong>{formatLongFr(clock.workDate)}</strong>.</p>
      {!clock.disabledReason && <p className="text-muted">{state.detail}</p>}
      {clock.lastPoint ? <p className="flex flex-wrap items-center gap-x-2 text-muted"><Clock3 aria-hidden className="h-4 w-4" />Dernière action : <strong className="font-medium text-fg">{attendanceLabels[clock.lastPoint.kind]}</strong><time dateTime={clock.lastPoint.at}>{attendanceInstant(clock.lastPoint.at, clock.timeZone)}</time></p>
        : <p className="text-muted">Aucune action enregistrée pour cette journée.</p>}
    </div>

    {viewedDate !== clock.workDate && <Alert level="info">La journée consultée plus bas est le {formatShortFr(viewedDate)}. Les boutons ci-dessous enregistrent l’heure actuelle, pour la journée de service du {formatShortFr(clock.workDate)}.</Alert>}
    {clock.staleSession && <Alert level="warning">Cette session a commencé le {formatMediumFr(clock.staleSession.workDate)}. Si vous avez oublié de pointer votre sortie, demandez plutôt une correction de cette journée : une sortie pointée maintenant compterait tout le temps écoulé. <Link className="mt-2 block font-medium underline" href={`/pointage?teamId=${encodeURIComponent(clock.teamId)}&date=${clock.staleSession.workDate}#journee`}>Ouvrir la journée du {formatMediumFr(clock.staleSession.workDate)}</Link></Alert>}
    {clock.disabledReason ? <Alert level="info">{clock.disabledReason}{clock.openInOtherTeam && <Link className="mt-2 block font-medium underline" href={`/pointage?teamId=${encodeURIComponent(clock.openInOtherTeam.id)}&date=${clock.openInOtherTeam.workDate}`}>Reprendre le service dans {clock.openInOtherTeam.name}</Link>}</Alert> : null}

    <form action={submit} aria-label="Actions de ma badgeuse" className="space-y-3">
      <input type="hidden" name="operation" value="clock" />
      <input type="hidden" name="teamId" value={clock.teamId} />
      <input type="hidden" name="eventId" value={eventId} />
      <input type="hidden" name="snapshotToken" value={clock.snapshotToken} />
      {!clock.disabledReason && <fieldset disabled={pending || uncertain || refreshing} className={`grid gap-3 disabled:opacity-60 ${clock.allowedKinds.length === 1 ? 'grid-cols-1' : 'grid-cols-2'}`}>
        <legend className="sr-only">Choisir mon prochain pointage</legend>
        {clock.allowedKinds.map((kind) => {
          const Icon = attendanceIcons[kind];
          return <Button key={kind} name="kind" value={kind} type="submit" size="lg" variant={kind === 'OUT' ? 'secondary' : 'primary'} className="h-14 w-full">
            <Icon className="h-5 w-5" aria-hidden />{attendanceLabels[kind]}
          </Button>;
        })}
      </fieldset>}
      {pending && <p role="status" className="text-sm text-muted">Enregistrement auprès du serveur…</p>}
      {result.error && <Alert level="danger">{result.error}</Alert>}
      {uncertain && <Button type="submit" name="retry" value="true" variant="secondary" disabled={pending} className="h-auto min-h-11 w-full py-3">Vérifier et réessayer la même action</Button>}
      {recorded && <div role="status" className="flex items-start gap-3 rounded-control border border-success/20 bg-success-soft p-4 text-success">
        <Check className="mt-0.5 h-5 w-5 shrink-0" aria-hidden />
        <div className="min-w-0 text-sm"><p className="font-semibold">{attendanceLabels[recorded.kind]} enregistrée à <time dateTime={recorded.occurredAt}>{attendanceInstant(recorded.occurredAt, recorded.timeZone)}</time>.</p><p className="mt-1">Confirmé par le serveur · {recorded.timeZone} · journée du {formatShortFr(recorded.workDate)}.{recorded.replayed && ' Cette action était déjà enregistrée : aucun doublon.'}</p></div>
      </div>}
    </form>

    <LiveClockMetrics key={clock.serverNow} clock={clock} />
    {clock.expected.plannedStartAt && clock.expected.plannedEndAt && <p className="text-sm text-muted">Service prévu : {attendanceInstant(clock.expected.plannedStartAt, clock.timeZone)} → {attendanceInstant(clock.expected.plannedEndAt, clock.timeZone)}.</p>}
    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-3 text-xs text-muted">
      <p>Heure du serveur · fuseau {clock.timeZone} · lecture à <time dateTime={clock.serverNow}>{attendanceInstant(clock.serverNow, clock.timeZone)}</time>.</p>
      <Link href={`/pointage?teamId=${encodeURIComponent(clock.teamId)}&date=${clock.workDate}#journee`} className="text-sm font-medium text-primary-ink underline">Voir cette journée</Link>
    </div>
  </Card>;
}
