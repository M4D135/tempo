import { CalendarDays, Clock3, Coffee, Moon, Sun } from 'lucide-react';
import { Alert } from '@/components/ui';
import { formatDayMonthFr, formatMediumFr } from '@/lib/dates';
import { formatTimeOfDay } from '@/lib/time-of-day';
import type { TeamPlanningRevision, TeamPlanningSettings } from '@/server/domain/team-planning';
import { rotationPreview } from './planning-settings-tools';

export function RotationPreview({ settings, startDate, offset = 0, title = 'Aperçu daté de la rotation', revisions, positionCode, endDate, cycleCode }: {
  settings: TeamPlanningSettings; startDate: string; offset?: number; title?: string; revisions?: readonly TeamPlanningRevision[]; positionCode?: string; endDate?: string; cycleCode?: string | null;
}) {
  let preview;
  try { preview = rotationPreview(settings, startDate, offset, { revisions, positionCode, endDate, cycleCode }); }
  catch (error) { return <Alert level="info">{error instanceof Error ? error.message : 'Complétez les paramètres pour voir l’aperçu.'}</Alert>; }
  const errors = preview.rows.filter((row) => row.error);
  const notices = preview.rows.flatMap((row) => row.notices.map((notice) => ({ date: row.date, notice })));
  const weeks = [preview.rows.slice(0, 7), preview.rows.slice(7)].filter((rows) => rows.length);
  return <section aria-label={title} className="min-w-0 overflow-hidden rounded-card border border-line bg-raised">
    <div className="space-y-4 border-b border-line bg-primary-soft/15 p-4 sm:p-5">
      <div className="flex flex-wrap items-start justify-between gap-3"><div className="flex min-w-0 items-start gap-3"><span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-control bg-primary-soft text-primary-ink"><CalendarDays className="h-5 w-5" aria-hidden /></span><div className="min-w-0"><h3 className="font-semibold tracking-tight">{title}</h3><p className="mt-1 break-words text-xs text-muted">Du {formatMediumFr(startDate)} au {formatMediumFr(preview.end)} · {settings.timezone}</p></div></div><span className="rounded-full border border-info/15 bg-info-soft px-2.5 py-1 text-xs font-medium text-info">Indicatif · non enregistré</span></div>
      <dl className="grid grid-cols-3 gap-2 sm:gap-3">
        <div className="min-w-0 rounded-control border border-line/70 bg-raised/80 p-3"><dt className="flex flex-wrap items-center gap-1.5 text-xs text-muted"><Sun className="h-3.5 w-3.5" aria-hidden />Jours avec service</dt><dd className="mt-2 text-xl font-semibold tabular-nums tracking-tight">{preview.workingDays}</dd></div>
        <div className="min-w-0 rounded-control border border-line/70 bg-raised/80 p-3"><dt className="flex flex-wrap items-center gap-1.5 text-xs text-muted"><Coffee className="h-3.5 w-3.5" aria-hidden />Jours de repos</dt><dd className="mt-2 text-xl font-semibold tabular-nums tracking-tight">{preview.restDays}</dd></div>
        <div className="min-w-0 rounded-control border border-line/70 bg-raised/80 p-3"><dt className="flex flex-wrap items-center gap-1.5 text-xs text-muted"><Clock3 className="h-3.5 w-3.5" aria-hidden />Heures illustrées</dt><dd className="mt-2 text-xl font-semibold tabular-nums tracking-tight">{(preview.totalMinutes / 60).toLocaleString('fr-FR', { maximumFractionDigits: 2 })}<span className="ml-1 text-sm font-normal text-muted">h</span></dd></div>
      </dl>
      {errors.length > 0 && <p className="text-xs text-warning">Totaux sur les dates calculables ; les horaires signalés ci-dessous restent à vérifier.</p>}
    </div>
    <div className="space-y-4 p-4 sm:p-5">
    <p className="text-xs leading-relaxed text-muted">{settings.mode === 'OFFICE' ? 'Exemple bureau du lundi au vendredi. Le rythme individuel de chaque personne sera appliqué dans le brouillon.' : 'Lecture du cycle, sans absences ni jours fériés individuels. Un jour de repos est défini par la rotation, même le week-end.'} Les affectations, compétences et besoins de couverture seront vérifiés dans la simulation du brouillon.</p>
    {revisions && <p className="text-xs text-muted">Les changements de révision déjà enregistrés sont appliqués à chaque date de cet aperçu.</p>}
    {weeks.map((rows, index) => <div key={rows[0].date} className="space-y-2"><div className="flex items-center gap-3"><p className="shrink-0 text-xs font-semibold text-muted">{rows.length === 1 ? `Jour ${index * 7 + 1}` : `Jours ${index * 7 + 1} à ${index * 7 + rows.length}`}</p><span aria-hidden className="h-px grow bg-line" /></div><div className="grid grid-cols-2 gap-2 sm:grid-cols-4 xl:grid-cols-7">{rows.map((row) => {
      const night = row.shifts.some((shift) => shift.endDayOffset > 0);
      const DayIcon = row.shifts.length ? night ? Moon : Sun : Coffee;
      return <div key={row.date} className={`min-w-0 rounded-control border border-t-[3px] p-3 ${row.error ? 'border-danger/30 border-t-danger bg-danger-soft' : row.shifts.length ? night ? 'border-primary/20 border-t-primary bg-primary-soft/25' : 'border-info/20 border-t-info bg-info-soft/25' : 'border-line/60 border-t-line bg-sunken/60'}`} data-preview-date={row.date}>
        <div className="flex items-start justify-between gap-1"><p className="text-xs font-semibold">{formatDayMonthFr(row.date)}</p>{!row.error && <DayIcon className={`h-3.5 w-3.5 shrink-0 ${row.shifts.length ? night ? 'text-primary-ink' : 'text-info' : 'text-muted'}`} aria-hidden />}</div>
        {row.cycleDay && <p className="mt-1 text-xs text-muted">Jour {row.cycleDay} du cycle</p>}
        {row.error ? <p className="mt-3 text-xs font-medium text-danger">Horaire à vérifier</p> : row.shifts.length ? <ul className="mt-3 space-y-3">{row.shifts.map((shift) => <li key={shift.id} className="text-xs"><p className="break-words font-semibold">{shift.label}</p><p className="mt-1 tabular-nums text-muted">{formatTimeOfDay(shift.startMinute)}–{formatTimeOfDay(shift.endMinute)}{shift.endDayOffset ? ' (+1 j)' : ''}</p><p className="mt-1 text-muted">{(shift.minutes / 60).toLocaleString('fr-FR', { maximumFractionDigits: 2 })} h nettes{shift.breakMinutes ? ` · pause ${shift.breakMinutes} min` : ''}</p></li>)}</ul> : <p className="mt-3 text-xs text-muted">Repos</p>}
      </div>;
    })}</div></div>)}
    {errors.length > 0 && <Alert level="warning"><ul className="space-y-1">{errors.map((row) => <li key={row.date}>{formatMediumFr(row.date)} : {row.error}</li>)}</ul></Alert>}
    {notices.length > 0 && <Alert level="warning"><ul className="space-y-1">{notices.map((item, index) => <li key={`${item.date}-${index}`}>{formatMediumFr(item.date)} : {item.notice}</li>)}</ul></Alert>}
    <p className="text-xs text-muted">Les nuits commencent à la date affichée. La durée nette utilise les instants réels et déduit la pause ; elle peut varier au changement d’heure. Cet aperçu ne valide pas la rotation complète.</p>
    </div>
  </section>;
}
