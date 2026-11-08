import Link from 'next/link';
import { ClipboardList, ArrowLeft, ArrowRight, FileDown } from 'lucide-react';
import { Button, Card, Pill } from '@/components/ui';
import { ExportDownload } from '@/components/export-download';
import { ATTENDANCE_REVIEW_TYPES, type AttendanceReviewRow, type AttendanceReviewType } from '@/server/domain/attendance-review-queue';
import { ATTENDANCE_MARKER_LABELS, type AttendanceMarker } from '@/server/domain/attendance-working-time';
import type { getAttendanceReviewQueue } from '@/server/services/attendance-review-queue';

type Data = Awaited<ReturnType<typeof getAttendanceReviewQueue>>;
const LABELS: Record<AttendanceReviewType, string> = {
  PENDING_CORRECTION: 'Correction en attente', OPEN_SESSION: 'Sortie à vérifier', LONG_SESSION: 'Journée très longue', INCOMPLETE: 'Journée incohérente',
  NO_PUNCH: 'Prévu sans pointage', DURATION_VARIANCE: 'Écart de durée', SOURCE_ERROR: 'Sources à vérifier', WORKING_TIME: 'Repère de durée du travail',
};
const NOTES: Record<AttendanceReviewType, string> = {
  PENDING_CORRECTION: 'Une proposition attend la décision d’un responsable. Les traces d’origine sont conservées.',
  OPEN_SESSION: 'Une entrée ou une pause reste ouverte après la période prévue, ou sur une ancienne journée sans planning. Vérifiez le contexte avant de demander une correction.',
  LONG_SESSION: 'Plus de 14 heures enregistrées sur une journée, même sans service prévu : une sortie a peut-être été oubliée puis pointée plus tard. Vérifiez avant de valider.',
  INCOMPLETE: 'La suite des entrées, pauses et sorties n’est pas cohérente. Ouvrez la chronologie pour la vérifier.',
  NO_PUNCH: 'Le service publié est terminé, mais aucun pointage n’est enregistré. La présence reste à confirmer ; ce constat ne prouve pas une absence.',
  DURATION_VARIANCE: 'Le temps enregistré diffère du prévu, après déduction des absences confirmées, au-delà de la tolérance configurée.',
  SOURCE_ERROR: 'Les sources de cette journée ne permettent pas un calcul fiable. Consultez le détail avec un administrateur.',
  WORKING_TIME: 'Aucun autre motif : seuls des repères de durée du travail signalent cette journée. Regardez le contexte avant de la valider.',
};
const field = 'w-full min-w-0 rounded-control border border-line bg-raised px-3 py-2 text-sm';
const dateLabel = (date: string) => `${date.slice(8, 10)}/${date.slice(5, 7)}/${date.slice(0, 4)}`;
const minutes = (value: number) => {
  if (value !== 0 && Math.abs(value) * 60 < 1) return 'moins de 1 s';
  const seconds = Math.floor(Math.abs(value) * 60);
  return `${Math.floor(seconds / 3600)} h ${String(Math.floor(seconds % 3600 / 60)).padStart(2, '0')}${seconds % 60 ? ` min ${String(seconds % 60).padStart(2, '0')} s` : ''}`;
};
const dayMonth = (date: string) => `${date.slice(8, 10)}/${date.slice(5, 7)}`;
function markerText(marker: AttendanceMarker) {
  const measured = marker.code === 'LONG_DAY' ? `${minutes(marker.minutes)} enregistrées`
    : marker.code === 'NO_BREAK' ? `séquence de ${minutes(marker.minutes)}`
    : marker.code === 'SHORT_REST' ? `${minutes(marker.minutes)} mesurées`
    : `${minutes(marker.minutes)} connues depuis le lundi ${dayMonth(marker.weekStart ?? '')}`;
  return `${ATTENDANCE_MARKER_LABELS[marker.code]} · ${measured}`;
}
const exportHref = (data: Data) => `/api/v1/exports/pointage?${new URLSearchParams({ teamId: data.team.id, from: data.filters.from, to: data.filters.to })}`;
function pageHref(data: Data, page: number) {
  const search = new URLSearchParams({ teamId: data.team.id, reviewFrom: data.filters.from, reviewTo: data.filters.to,
    reviewType: data.filters.type, reviewQuery: data.filters.query, reviewPage: String(page) });
  return `/equipe-maintenant?${search}#pointages-a-examiner`;
}
function ReviewRow({ row, teamId }: { row: AttendanceReviewRow; teamId: string }) {
  const href = `/pointage?${new URLSearchParams({ teamId, userId: row.userId, date: row.workDate })}`;
  return <li className="grid gap-3 py-5 md:grid-cols-[minmax(0,1fr)_minmax(0,2fr)_auto] md:items-start">
    <div className="min-w-0"><h3 className="font-semibold break-words">{row.name}</h3><p className="mt-1 text-sm">Service du {dateLabel(row.workDate)}</p><p className="text-xs text-muted mt-1">{row.timeZone}</p></div>
    <div className="min-w-0 space-y-2"><Pill tone={row.type === 'PENDING_CORRECTION' ? 'info' : 'warning'}>{LABELS[row.type]}</Pill><p className="text-sm leading-relaxed">{NOTES[row.type]}</p>
      {row.type !== 'PENDING_CORRECTION' && row.type !== 'SOURCE_ERROR' && <p className="text-xs text-muted leading-relaxed">
        {row.workedMilliseconds !== null && <>Enregistré : {minutes(row.workedMilliseconds / 60_000)}{row.type === 'OPEN_SESSION' ? ' · segments terminés uniquement' : ''}. </>}
        {row.expectedMinutes !== null ? <>Prévu : {minutes(row.expectedMinutes)}. </> : 'Aucun prévu publié. '}
        {row.deltaMinutes !== null && <>Écart : {row.deltaMinutes < 0 ? '−' : '+'}{minutes(row.deltaMinutes)}. Tolérance : {row.toleranceMinutes} min.</>}
      </p>}
      {row.markers.length > 0 && <div role="group" aria-label="Repères de durée du travail" className="space-y-1 rounded-control border border-line bg-sunken p-3">
        <p className="text-xs font-medium">Repères de durée du travail</p>
        {row.markers.map((marker) => <p key={marker.code} className="text-xs leading-relaxed break-words">{markerText(marker)}</p>)}
        <p className="text-xs text-muted leading-relaxed">Aides non bloquantes : un accord collectif peut prévoir d’autres limites.</p>
      </div>}
      {row.corrected && <p className="text-xs text-muted">Calcul issu de la correction approuvée et des pointages ultérieurs.</p>}
      {row.previousApproval && <p className="text-xs text-warning">Une validation existe, mais ses sources ont changé ou une nouvelle correction est en attente.</p>}
    </div>
    <Link href={href} className="text-sm text-primary-ink underline underline-offset-2 whitespace-nowrap">Examiner la journée</Link>
  </li>;
}

export function AttendanceReviewPanel({ data }: { data: Data }) {
  return <Card id="pointages-a-examiner" aria-label="Pointages à examiner" className="space-y-5 scroll-mt-24">
    <div className="space-y-2"><h2 className="flex items-center gap-2 font-semibold text-lg"><ClipboardList className="h-5 w-5 shrink-0 text-primary-ink" aria-hidden />Pointages à examiner</h2>
      <p className="text-sm text-muted leading-relaxed">{data.team.name} · du {dateLabel(data.filters.from)} au {dateLabel(data.filters.to)}. Les services encore en cours au planning ne sont pas signalés comme sorties à vérifier.</p>
      <p className="text-xs text-muted leading-relaxed">Repères de durée du travail : journée de plus de 10 h, 6 h de travail sans pause de 20 min, repos de moins de 11 h, semaine de plus de 48 h. Ce sont des aides à l’examen, calculées sur les pointages terminés ; elles ne bloquent aucune validation.</p>
      {data.exportsEnabled && <ExportDownload href={exportHref(data)} label="Exporter le décompte de la période (.csv)"
        className="press inline-flex min-h-10 px-3.5 py-2 rounded-control border border-line bg-raised text-sm font-medium items-center gap-2 hover:text-primary-ink disabled:opacity-50">
        <FileDown className="h-4 w-4 shrink-0" aria-hidden />Exporter le décompte de la période (.csv)
      </ExportDownload>}
    </div>
    <form method="get" action="/equipe-maintenant#pointages-a-examiner" className="grid gap-3 sm:grid-cols-2 xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1.4fr)_minmax(0,1.5fr)_auto] xl:items-end">
      <input type="hidden" name="teamId" value={data.team.id} />
      <label className="grid gap-1 text-sm min-w-0">Début de la période<input type="date" name="reviewFrom" defaultValue={data.filters.from} max={data.today} required className={field} /></label>
      <label className="grid gap-1 text-sm min-w-0">Fin de la période<input type="date" name="reviewTo" defaultValue={data.filters.to} max={data.today} required className={field} /></label>
      <label className="grid gap-1 text-sm min-w-0">Motif de vérification<select name="reviewType" defaultValue={data.filters.type} className={field}><option value="ALL">Tous les motifs</option>{ATTENDANCE_REVIEW_TYPES.map((type) => <option key={type} value={type}>{LABELS[type]} ({data.counts[type]})</option>)}</select></label>
      <label className="grid gap-1 text-sm min-w-0">Nom dans la file<input type="search" name="reviewQuery" defaultValue={data.filters.query} maxLength={100} placeholder="Nom ou prénom" className={field} /></label>
      <Button variant="secondary">Examiner la période</Button>
    </form>
    <p className="text-xs text-muted leading-relaxed">Période limitée à 31 jours. {data.checkedDays} journée{data.checkedDays > 1 ? 's' : ''} avec sources examinée{data.checkedDays > 1 ? 's' : ''}. Les validations dont les sources sont inchangées sont retirées de cette file. Vos propres journées sont confiées à un autre responsable.</p>
    <div className="flex flex-wrap gap-2 text-sm"><Pill>{data.total} journée{data.total > 1 ? 's' : ''} à examiner</Pill><span className="text-muted">Les compteurs des motifs suivent la période et la recherche par nom.</span></div>
    {data.rows.length ? <ul className="divide-y divide-line">{data.rows.map((row) => <ReviewRow key={`${row.userId}:${row.workDate}`} row={row} teamId={data.team.id} />)}</ul>
      : <p className="rounded-control bg-success-soft/50 p-4 text-sm text-success">Aucune journée à examiner pour cette période et ces filtres.</p>}
    {data.pages > 1 && <nav aria-label="Pages des pointages à examiner" className="flex flex-wrap items-center justify-between gap-3 text-sm">
      {data.page > 1 ? <Link href={pageHref(data, data.page - 1)} className="inline-flex items-center gap-1 text-primary-ink underline"><ArrowLeft className="h-4 w-4" aria-hidden />Précédente</Link> : <span />}
      <span className="text-muted">Page {data.page} sur {data.pages} · {data.total} journées</span>
      {data.page < data.pages ? <Link href={pageHref(data, data.page + 1)} className="inline-flex items-center gap-1 text-primary-ink underline">Suivante<ArrowRight className="h-4 w-4" aria-hidden /></Link> : <span />}
    </nav>}
    <p className="text-xs text-muted leading-relaxed">Lecture seule · {new Intl.DateTimeFormat('fr-FR', { dateStyle: 'short', timeStyle: 'short', timeZone: data.timeZone }).format(new Date(data.asOf))} · {data.timeZone}. Durées affichées à la seconde écoulée ; les écarts sont calculés à la précision des sources. Les corrections se proposent et se valident dans le détail de la journée.</p>
  </Card>;
}
