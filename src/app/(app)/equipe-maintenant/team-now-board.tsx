'use client';
import { useEffect, useMemo, useRef, useState, useTransition, type ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { RefreshCw, Clock3, CalendarDays, ClipboardCheck, UsersRound, CheckCircle2 } from 'lucide-react';
import { Button, Card, PageHeader, cn } from '@/components/ui';
import { TEAM_NOW_STATES, type TeamNowRow, type TeamNowState } from '@/server/domain/team-attendance-now';
import type { getTeamAttendanceNow } from '@/server/services/team-attendance-now';
import { serverReachable } from '@/lib/server-reachable';

type State = Awaited<ReturnType<typeof getTeamAttendanceNow>>;
const LABELS: Record<TeamNowState, string> = { WORKING: 'En service', BREAK: 'En pause', OUT: 'Sorti', EXPECTED: 'Attendu au planning', PLANNED_ABSENCE: 'Absence prévue', REST: 'Repos au planning', UNPUBLISHED: 'Prévu non publié', DISABLED: 'Pointage désactivé', REVIEW: 'À vérifier', OTHER_TEAM: 'Session dans une autre équipe' };
const SOURCE_LABELS = { punches: 'Pointages enregistrés', approved_correction: 'Correction approuvée et pointages', published_planning: 'Planning publié', confirmed_leave: 'Absence confirmée dans Tempo', configuration: 'Paramètres de l’équipe', none: 'Aucune source publiée' };
const EVENT_LABELS = { IN: 'Entrée', OUT: 'Sortie', BREAK_START: 'Début de pause', BREAK_END: 'Fin de pause' };
const COLORS: Record<TeamNowState, string> = { WORKING: 'bg-success-soft text-success', BREAK: 'bg-info-soft text-info', OUT: 'bg-sunken text-muted', EXPECTED: 'bg-warning-soft text-warning', PLANNED_ABSENCE: 'bg-info-soft text-info', REST: 'bg-sunken text-muted', UNPUBLISHED: 'bg-sunken text-muted', DISABLED: 'bg-sunken text-muted', REVIEW: 'bg-warning-soft text-warning', OTHER_TEAM: 'bg-warning-soft text-warning' };
const field = 'border border-line bg-raised rounded-control px-3 py-2 text-sm';
const normalized = (value: string) => value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLocaleLowerCase('fr-FR');
const duration = (milliseconds: number) => `${Math.floor(milliseconds / 3_600_000)} h ${String(Math.floor(milliseconds % 3_600_000 / 60_000)).padStart(2, '0')}`;
const dateLabel = (date: string) => `${date.slice(8, 10)}/${date.slice(5, 7)}/${date.slice(0, 4)}`;
const dayHref = (teamId: string, userId: string, date: string) => `/pointage?teamId=${encodeURIComponent(teamId)}&userId=${encodeURIComponent(userId)}&date=${date}`;

function PersonRow({ row, teamId }: { row: TeamNowRow; teamId: string }) {
  const clock = (at: number, timeZone = row.timeZone) => new Intl.DateTimeFormat('fr-FR', { hour: '2-digit', minute: '2-digit', timeZone }).format(at);
  return <Card className="grid gap-4 transition-colors hover:border-primary/25 md:grid-cols-[minmax(0,1.1fr)_minmax(0,1.5fr)_minmax(0,1fr)_auto] md:items-start">
    <div className="flex min-w-0 items-start gap-3"><span aria-hidden className="flex h-10 w-10 shrink-0 items-center justify-center rounded-control bg-primary-soft text-sm font-semibold text-primary-ink">{row.name.trim().split(/\s+/).slice(0, 2).map((part) => part[0]).join('')}</span><div className="min-w-0"><h3 className="font-semibold break-words">{row.name}</h3><p className="text-xs text-muted mt-1">Service du {dateLabel(row.workDate)}</p><p className="text-xs text-muted">{row.timeZone}</p></div></div>
    <div className="min-w-0 space-y-2"><span className={cn('inline-flex items-center rounded-full px-2.5 py-1 text-xs font-semibold', COLORS[row.state])}>{LABELS[row.state]}</span><p className="text-sm leading-relaxed">{row.note}</p><p className="text-xs text-muted">Source : {SOURCE_LABELS[row.source]}</p>
      {row.lastEvent && <p className="text-xs text-muted">{EVENT_LABELS[row.lastEvent.kind]} enregistrée le {new Intl.DateTimeFormat('fr-FR', { dateStyle: 'short', timeZone: row.timeZone }).format(row.lastEvent.at)} à {clock(row.lastEvent.at)}</p>}
    </div>
    <div className="space-y-2 text-sm min-w-0"><p className="flex items-center gap-2 font-medium"><CalendarDays aria-hidden className="h-4 w-4 shrink-0" />Service prévu</p>{row.planned ? <><p>{clock(row.planned.startsAt, row.planned.timeZone)} – {clock(row.planned.endsAt, row.planned.timeZone)}</p><p className="text-xs text-muted">Début le {dateLabel(row.planned.date)} · {row.planned.timeZone}</p></> : <p className="text-muted text-xs">{row.state === 'REST' ? 'Aucun service attribué' : 'Aucun horaire publié affichable'}</p>}
      {row.workedMilliseconds !== null && <p className="text-xs text-muted">Temps calculé : {duration(row.workedMilliseconds)}{row.state === 'WORKING' || row.state === 'BREAK' ? ' · provisoire' : ''}</p>}
    </div>
    <div className="flex flex-wrap md:flex-col gap-3 text-sm"><Link href={dayHref(teamId, row.userId, row.workDate)} className="text-primary-ink underline underline-offset-2">Voir la journée</Link>{row.correctionDates.map((date) => <Link key={date} href={dayHref(teamId, row.userId, date)} className="text-warning underline underline-offset-2">Correction du {dateLabel(date)}</Link>)}</div>
  </Card>;
}

export function TeamNowBoard({ state, reviewQueue }: { state: State; reviewQueue?: ReactNode }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [refreshError, setRefreshError] = useState(false);
  const [freshness, setFreshness] = useState({ asOf: state.asOf, seconds: 0 });
  const received = useRef({ asOf: state.asOf, at: 0 });
  useEffect(() => {
    received.current = { asOf: state.asOf, at: performance.now() };
    const interval = window.setInterval(() => {
      const age = Math.floor((performance.now() - received.current.at) / 1000);
      setFreshness({ asOf: received.current.asOf, seconds: age });
    }, 10_000);
    return () => window.clearInterval(interval);
  }, [state.asOf]);
  // Constat U2 : n’actualiser que si le serveur répond ; sinon l’alerte de
  // données anciennes s’affiche et la vue reste en place.
  const refresh = () => {
    void serverReachable().then((reachable) => {
      setRefreshError(!reachable);
      if (reachable) startTransition(() => router.refresh());
    });
  };
  useEffect(() => {
    if (pending) return;
    const update = () => {
      if (document.visibilityState !== 'visible') return;
      void serverReachable().then((reachable) => {
        setRefreshError(!reachable);
        if (reachable) startTransition(() => router.refresh());
      });
    };
    const interval = window.setInterval(update, 60_000);
    document.addEventListener('visibilitychange', update);
    window.addEventListener('focus', update);
    return () => { window.clearInterval(interval); document.removeEventListener('visibilitychange', update); window.removeEventListener('focus', update); };
  }, [router, pending]);
  const [query, setQuery] = useState('');
  const [pendingLimit, setPendingLimit] = useState(20);
  const [filter, setFilter] = useState<TeamNowState | 'ALL'>('ALL');
  const searched = useMemo(() => state.rows.filter((row) => normalized(row.name).includes(normalized(query.trim()))), [state.rows, query]);
  const counts = useMemo(() => Object.fromEntries(TEAM_NOW_STATES.map((status) => [status, searched.filter((row) => row.state === status).length])) as Record<TeamNowState, number>, [searched]);
  const visible = filter === 'ALL' ? searched : searched.filter((row) => row.state === filter);
  const corrections = searched.reduce((sum, row) => sum + row.pendingCorrections, 0);
  const asOf = new Intl.DateTimeFormat('fr-FR', { dateStyle: 'short', timeStyle: 'medium', timeZone: state.timeZone }).format(new Date(state.asOf));
  return <div className="space-y-6">
    <PageHeader title="Suivi d’équipe" subtitle="Pointages constatés, services publiés et absences prévues, réunis pour suivre l’équipe." actions={<><Link href={`/pointage/bilan?teamId=${encodeURIComponent(state.team.id)}&vue=team`} className="text-sm text-primary-ink underline">Bilan de la période</Link>{reviewQueue && <Link href="#pointages-a-examiner" className="text-sm text-primary-ink underline underline-offset-2">Pointages à examiner</Link>}<Button variant="secondary" loading={pending} onClick={refresh}><RefreshCw aria-hidden className="h-4 w-4" />Actualiser</Button></>} />
    <div className="flex flex-wrap items-end justify-between gap-3"><form method="get" className="flex flex-wrap items-end gap-2"><label className="grid gap-1 text-sm">Équipe<select name="teamId" defaultValue={state.team.id} className={field}>{state.teams.map((team) => <option key={team.id} value={team.id}>{team.name}</option>)}</select></label><Button variant="secondary">Afficher</Button></form><p role="status" className="text-xs text-muted">{pending ? 'Actualisation en cours…' : `Situation lue le ${asOf} · ${state.timeZone}`}</p></div>
    {(refreshError || (freshness.asOf === state.asOf && freshness.seconds >= 120)) && <p role="alert" className="rounded-control bg-warning-soft p-3 text-sm text-warning">La situation n’a pas pu être actualisée récemment. Les dernières données restent affichées ; vérifiez votre connexion puis utilisez Actualiser.</p>}
    <div className="rounded-control border border-info/15 bg-info-soft/60 px-4 py-3 text-sm text-info">{state.features.attendance && state.features.attendance_web ? "Sans entrée enregistrée, la présence reste à confirmer. Chaque état ci-dessous indique sa source." : "Le pointage est désactivé pour cette équipe. Les services publiés, les absences confirmées et les traces existantes restent visibles ; aucune entrée manquante n’est déduite du planning."}</div>
    <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
      <Card className="space-y-3"><div className="flex items-center justify-between gap-2"><p className="text-xs font-medium text-muted sm:text-sm">Sessions ouvertes ici</p><UsersRound className="h-5 w-5 shrink-0 text-success" aria-hidden /></div><p className="text-4xl font-semibold tabular-nums tracking-tight">{counts.WORKING + counts.BREAK}</p><p className="text-xs text-muted">{counts.WORKING} en service · {counts.BREAK} en pause</p></Card>
      <Card className="space-y-3"><div className="flex items-center justify-between gap-2"><p className="text-xs font-medium text-muted sm:text-sm">Attendus sans entrée</p><Clock3 className="h-5 w-5 shrink-0 text-warning" aria-hidden /></div><p className="text-4xl font-semibold tabular-nums tracking-tight">{counts.EXPECTED}</p><p className="text-xs text-muted">Selon le planning publié</p></Card>
      <Card className="col-span-2 flex items-center justify-between gap-3 sm:col-span-1 sm:block sm:space-y-3"><div className="flex items-center gap-2 text-sm text-muted"><ClipboardCheck className="h-5 w-5 shrink-0 text-primary-ink" aria-hidden /><span>Corrections en attente</span></div><p className="text-4xl font-semibold tabular-nums tracking-tight">{corrections}</p><p className="hidden text-xs text-muted sm:block">Personnes de la sélection</p></Card>
    </div>
    <div className="space-y-3"><div className="flex flex-col gap-3 sm:flex-row sm:items-end"><label className="grid gap-1 text-sm flex-1 min-w-0">Rechercher une personne<input type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Nom ou prénom" className={`${field} w-full`} /></label><label className="grid gap-1 text-sm">État<select className={field} value={filter} onChange={(event) => setFilter(event.target.value as TeamNowState | 'ALL')}><option value="ALL">Tous les états ({searched.length})</option>{TEAM_NOW_STATES.map((status) => <option key={status} value={status}>{LABELS[status]} ({counts[status]})</option>)}</select></label></div><p className="text-xs text-muted">{visible.length} personne{visible.length > 1 ? 's' : ''} affichée{visible.length > 1 ? 's' : ''} sur {state.rows.length} dans l’équipe. Les compteurs suivent la recherche ; le filtre d’état réduit la liste.</p></div>
    <section className="space-y-3" aria-label="Situation des personnes">{visible.map((row) => <PersonRow key={row.userId} row={row} teamId={state.team.id} />)}{!visible.length && <Card><p className="text-sm text-muted">{state.rows.length ? 'Aucune personne ne correspond à cette recherche et à cet état.' : 'Aucune personne rattachée à cette équipe pour la situation actuelle.'}</p></Card>}</section>
    {reviewQueue}
    <Card id="corrections" className="space-y-4 scroll-mt-6"><div><h2 className="flex items-center gap-2 font-semibold"><ClipboardCheck className="h-5 w-5 text-primary-ink" aria-hidden />Corrections à traiter · équipes gérées</h2><p className="text-sm text-muted mt-1">{state.pendingCorrections.length} correction{state.pendingCorrections.length > 1 ? 's' : ''} en attente, toutes dates et équipes autorisées confondues. Vos propres corrections sont confiées à un autre responsable.</p></div>{!state.pendingCorrections.length ? <p className="flex items-center gap-2 rounded-control bg-success-soft/50 p-3 text-sm text-success"><CheckCircle2 className="h-4 w-4" aria-hidden />Aucune correction à traiter.</p> : <ul className="divide-y divide-line">{state.pendingCorrections.slice(0, pendingLimit).map((correction) => <li key={correction.id} className="py-3 flex flex-wrap items-center justify-between gap-2"><div className="min-w-0"><p className="font-medium text-sm break-words">{correction.name}</p><p className="text-xs text-muted">{correction.teamName} · service du {dateLabel(correction.workDate)}</p></div><Link href={dayHref(correction.teamId, correction.userId, correction.workDate)} className="text-primary-ink underline text-sm">Examiner la correction</Link></li>)}</ul>}{state.pendingCorrections.length > pendingLimit && <Button variant="secondary" onClick={() => setPendingLimit((limit) => limit + 20)}>Afficher les corrections suivantes</Button>}</Card>
    <p className="text-xs text-muted">Les absences proviennent des demandes confirmées ; aucun retard n’est déduit de la tolérance de durée. La situation est relue chaque minute lorsque cet onglet est visible, ainsi qu’à votre retour. Vous pouvez aussi utiliser Actualiser. Vos filtres sont conservés. Une session d’un autre jour est signalée à vérifier, sauf si elle correspond au service de nuit publié encore en cours.</p>
  </div>;
}
