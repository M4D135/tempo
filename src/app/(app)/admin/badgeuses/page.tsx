import type { Metadata } from 'next';
import Link from 'next/link';
import { CalendarClock, Clock3, History } from 'lucide-react';
import { requirePageUser } from '@/server/auth';
import { getAttendanceAdmin, getAttendancePolicyHistory } from '@/server/services/attendance-admin';
import { formatLongFr, todayISO } from '@/lib/dates';
import { formatTimeOfDay } from '@/lib/time-of-day';
import { Button, Card, PageHeader, Alert } from '@/components/ui';
import { AttendancePolicyForm } from './policy-form';

export const metadata: Metadata = { title: 'Paramètres de la badgeuse' };
const control = 'w-full border border-line bg-raised rounded-control px-3 py-2 text-sm';
const enabledLabel = (value: { attendanceEnabled: boolean; webClockEnabled: boolean }) => value.attendanceEnabled && value.webClockEnabled ? 'Badgeuse activée' : 'Badgeuse désactivée';

export default async function AttendanceAdminPage({ searchParams }: { searchParams: Promise<{ teamId?: string }> }) {
  const actor = await requirePageUser();
  const state = await getAttendanceAdmin(actor);
  const query = await searchParams;
  const selected = state.teams.find((team) => team.id === query.teamId) ?? state.teams[0];
  const latest = state.policies.find((policy) => policy.teamId === selected?.id);
  const history = selected ? await getAttendancePolicyHistory(actor, selected.id) : null;
  const current = history?.current;
  const today = todayISO(latest?.timeZone ?? actor.timezone);
  const effectiveFrom = latest && latest.effectiveFrom > today ? latest.effectiveFrom : today;

  return <div className="space-y-6">
    <PageHeader title="Paramètres de la badgeuse" subtitle="Une règle par équipe, des changements datés et un historique conservé." backHref="/admin" backLabel="Administration" actions={
      <div className="flex flex-wrap gap-4 text-sm text-primary-ink"><Link href="/pointage" className="underline">Ma badgeuse</Link><Link href="/equipe-maintenant" className="underline">Suivi d’équipe</Link></div>
    } />
    {!selected ? <Alert level="info">Vous ne gérez aucune équipe pour le pointage.</Alert> : <>
      <form method="get" className="flex flex-wrap items-end gap-3">
        <label className="grid flex-1 gap-1 text-sm sm:max-w-sm">Équipe<select name="teamId" defaultValue={selected.id} className={control}>{state.teams.map((team) => <option key={team.id} value={team.id}>{team.name}</option>)}</select></label>
        <Button variant="secondary">Afficher</Button>
      </form>
      <section aria-label="Règle actuellement en vigueur" className="grid gap-3 md:grid-cols-3">
        <Card className="space-y-2"><p className="flex items-center gap-2 text-sm text-muted"><Clock3 className="h-4 w-4" aria-hidden />Aujourd’hui</p><p className="font-semibold">{current ? enabledLabel(current) : 'Aucune règle en vigueur'}</p><p className="text-xs text-muted">{current ? `Version ${current.version} · ${current.timeZone}` : 'Préparez la première règle de cette équipe.'}</p></Card>
        <Card className="space-y-2"><p className="flex items-center gap-2 text-sm text-muted"><CalendarClock className="h-4 w-4" aria-hidden />Changement de journée</p><p className="text-xl font-semibold tabular-nums">{current ? formatTimeOfDay(current.workDayStartMinutes) : 'À définir'}</p><p className="text-xs text-muted">Une session ouverte conserve toujours sa journée de service.</p></Card>
        <Card className="space-y-2"><p className="flex items-center gap-2 text-sm text-muted"><History className="h-4 w-4" aria-hidden />Changements programmés</p><p className="text-xl font-semibold tabular-nums">{history?.revisions.filter((revision) => revision.status === 'FUTURE').length ?? 0}</p><p className="text-xs text-muted">Les règles futures ne s’appliquent pas avant leur date.</p></Card>
      </section>
      <Card className="space-y-4">
        <div><h2 className="font-semibold">Règles de pointage · {selected.name}</h2><p className="mt-1 text-sm text-muted">Préparez une nouvelle révision. Les anciens pointages et leurs règles restent conservés.</p></div>
        {latest && <p className="text-sm text-muted">Dernière révision : {latest.version}, applicable à partir du {formatLongFr(latest.effectiveFrom)}. Le formulaire reprend ses valeurs.</p>}
        <AttendancePolicyForm teamId={selected.id} latest={latest} effectiveFrom={effectiveFrom} timeZone={actor.timezone} />
      </Card>
      <Card className="space-y-2" aria-label="État des rappels"><h2 className="font-semibold">Rappels en vigueur</h2><p className="text-sm">{current?.reminderEnabled ? `Activés : ${current.reminderDelayMinutes} minutes après la fin publiée` : 'Désactivés pour cette équipe'}</p>{current?.reminderEnabled && <p className="text-xs text-muted">{current.reminderManagerEscalationMinutes == null ? 'Aucune remontée au responsable.' : `Remontée après ${current.reminderManagerEscalationMinutes} minutes.`} {current.reminderQuietStartMinutes == null ? 'Aucune plage de silence.' : `Silence de ${formatTimeOfDay(current.reminderQuietStartMinutes)} à ${formatTimeOfDay(current.reminderQuietEndMinutes!)} · ${current.timeZone}.`} Le traitement est vérifié périodiquement ; une session terminée ou corrigée ne déclenche plus de rappel.</p>}<p className="text-xs text-muted">{history?.lastReminderAt ? `Dernier rappel créé le ${new Intl.DateTimeFormat("fr-FR", { dateStyle: "short", timeStyle: "short", timeZone: current?.timeZone ?? actor.timezone }).format(new Date(history.lastReminderAt))}.` : "Aucun rappel créé pour cette équipe."}</p></Card>
      <Card className="space-y-4"><h2 className="font-semibold">Historique des règles</h2>
        {!history?.revisions.length ? <p className="text-sm text-muted">La première règle apparaîtra ici après enregistrement.</p> : <details open={history.revisions.length <= 5}><summary className="cursor-pointer text-sm text-muted">{history.revisions.length} révision{history.revisions.length > 1 ? 's' : ''} conservée{history.revisions.length > 1 ? 's' : ''}</summary><ul className="mt-3 divide-y divide-line">{history.revisions.map((revision) => <li key={revision.id} className="space-y-1 py-3 text-sm">
          <div className="flex flex-wrap items-center justify-between gap-2"><p className="font-medium">Version {revision.version} · {formatLongFr(revision.effectiveFrom)}</p><span className={revision.status === 'CURRENT' ? 'text-success' : revision.status === 'FUTURE' ? 'text-primary-ink' : 'text-muted'}>{revision.status === 'CURRENT' ? 'En vigueur' : revision.status === 'FUTURE' ? 'Programmée' : 'Historique'}</span></div>
          <p>{enabledLabel(revision)} · {revision.timeZone}</p><p className="text-xs text-muted">Changement de journée à {formatTimeOfDay(revision.workDayStartMinutes)} · Tolérance de durée : {revision.attendanceToleranceMinutes} min · Rappels {revision.reminderEnabled ? `après ${revision.reminderDelayMinutes} min` : "désactivés"}</p>
        </li>)}</ul></details>}
      </Card>
    </>}
  </div>;
}
