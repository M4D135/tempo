import { Clock3, LogIn, LogOut, Pause, Play } from 'lucide-react';
import type { AttendanceKind, AttendancePoint } from '@/server/domain/attendance';

export const attendanceLabels: Record<AttendanceKind, string> = {
  IN: 'Entrée', BREAK_START: 'Pause', BREAK_END: 'Reprise', OUT: 'Sortie',
};
export const attendanceIcons = { IN: LogIn, BREAK_START: Pause, BREAK_END: Play, OUT: LogOut };

export const attendanceVariances: Record<string, string> = {
  NO_PLAN: 'Aucun horaire publié à comparer', MISSING: 'Aucun pointage enregistré pour le service prévu',
  DISABLED: 'Pointage désactivé pour cette journée', NOT_STARTED: 'Service à venir',
  INCOMPLETE: 'Journée ouverte : durée provisoire ou sortie à régulariser',
  MATCH: 'Dans la tolérance configurée', SHORT: 'Durée inférieure au prévu', EXCESS: 'Durée supérieure au prévu',
};

/** Affichage à la minute écoulée ; le calcul et les traces gardent leur précision. */
export function attendanceDuration(minutes: number): string {
  const whole = Math.max(0, Math.floor(minutes));
  return `${Math.floor(whole / 60)} h ${String(whole % 60).padStart(2, '0')} min`;
}

export function attendanceInstant(at: number | string, timeZone: string): string {
  return new Intl.DateTimeFormat('fr-FR', { dateStyle: 'short', timeStyle: 'medium', timeZone }).format(typeof at === 'string' ? new Date(at) : at);
}

export function AttendanceMetric({ label, value, detail, emphasis = false }: { label: string; value: string; detail?: string; emphasis?: boolean }) {
  return <div className={`h-full min-w-0 rounded-control border p-4 ${emphasis ? 'border-primary/20 bg-primary-soft/60' : 'border-line bg-sunken/60'}`}>
    <p className="text-xs font-medium text-muted">{label}</p>
    <p className={`mt-2 font-semibold tabular-nums tracking-tight ${emphasis ? 'text-3xl text-primary-ink sm:text-4xl' : 'text-xl sm:text-2xl'}`}>{value}</p>
    {detail && <p className="mt-1 text-xs text-muted">{detail}</p>}
  </div>;
}

export function AttendanceTimeline({ points, timeZone }: { points: readonly AttendancePoint[]; timeZone: string }) {
  if (!points.length) return <div className="flex items-center gap-3 rounded-control bg-sunken p-4 text-sm text-muted">
    <Clock3 className="h-5 w-5 shrink-0" aria-hidden />
    <p>Aucun pointage pour cette journée.</p>
  </div>;
  return <ol aria-label="Chronologie des pointages" className="divide-y divide-line">
    {points.map((point, index) => {
      const Icon = attendanceIcons[point.kind];
      return <li key={point.id ?? `${point.at}:${index}`} className="flex items-center gap-3 py-3">
        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-sunken text-muted"><Icon className="h-4 w-4" aria-hidden /></span>
        <div className="flex min-w-0 flex-1 flex-col gap-1 sm:flex-row sm:items-center sm:justify-between">
          <span className="text-sm font-medium">{attendanceLabels[point.kind]}</span>
          <time dateTime={new Date(point.at).toISOString()} className="text-sm tabular-nums text-muted">{attendanceInstant(point.at, timeZone)}</time>
        </div>
      </li>;
    })}
  </ol>;
}
