import type { Metadata } from 'next';
import Link from 'next/link';
import { requirePageUser } from '@/server/auth';
import { getAttendancePeriod } from '@/server/services/attendance-period';
import { attendanceWorkspace } from '@/server/services/attendance';
import { AttendanceError } from '@/server/domain/attendance';
import { DomainError } from '@/server/services/errors';
import { Alert, Button, Card, PageHeader } from '@/components/ui';
import { formatShortFr } from '@/lib/dates';
import { attendanceDuration } from '../attendance-display';

export const metadata: Metadata = { title: 'Bilan du pointage' };
const field = 'w-full min-w-0 rounded-control border border-line bg-raised px-3 py-2 text-sm';
const duration = (ms: number) => attendanceDuration(ms / 60000);
const signed = (minutes: number) => `${minutes < 0 ? '−' : '+'}${attendanceDuration(Math.abs(minutes))}`;
export default async function AttendancePeriodPage({ searchParams }: { searchParams: Promise<{ teamId?: string; date?: string; periode?: string; vue?: string; page?: string }> }) {
  const actor = await requirePageUser(); const query = await searchParams;
  const result = await (async () => {
    const teamId = query.teamId ?? (await attendanceWorkspace(actor)).teamId;
    if (!teamId) return { empty: true as const };
    return { data: await getAttendancePeriod(actor, { teamId, anchor: query.date, mode: query.periode, scope: query.vue, page: query.page }) };
  })().catch((error: unknown) => {
    if (!(error instanceof AttendanceError || error instanceof DomainError)) throw error;
    return { error: error.message };
  });
  if ('error' in result) return <div className="space-y-5"><PageHeader title="Bilan du pointage" backHref="/pointage" backLabel="Badgeuse" /><Alert level="warning">{result.error}</Alert><Link href={query.teamId ? `/pointage/bilan?teamId=${encodeURIComponent(query.teamId)}` : '/pointage/bilan'} className="text-primary-ink underline">Revenir à mon bilan hebdomadaire</Link></div>;
  if ('empty' in result) return <div className="space-y-5"><PageHeader title="Bilan du pointage" /><Alert level="info">Aucune équipe de pointage disponible.</Alert></div>;
  const data = result.data;
  const teamId = data.team.id;
  const href = (page: number) => `/pointage/bilan?${new URLSearchParams({ teamId, date: data.period.from, periode: data.period.mode, vue: data.scope, page: String(page) })}`;
  return <div className="space-y-5">
    <PageHeader title="Bilan du pointage" subtitle={`${data.team.name} · du ${formatShortFr(data.period.from)} au ${formatShortFr(data.period.to)}`} backHref={`/pointage?teamId=${encodeURIComponent(teamId)}`} backLabel="Badgeuse" />
    <Card><form method="get" className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5 lg:items-end"><input type="hidden" name="teamId" value={teamId} /><label className="grid gap-1 text-sm">Période<select name="periode" defaultValue={data.period.mode} className={field}><option value="week">Semaine</option><option value="month">Mois</option></select></label><label className="grid gap-1 text-sm">Date dans la période<input type="date" name="date" defaultValue={data.period.from} required className={field} /></label><label className="grid gap-1 text-sm">Périmètre<select name="vue" defaultValue={data.scope} className={field}><option value="self">Mon pointage</option>{data.canManage && <option value="team">Toute l’équipe</option>}</select></label><Button variant="secondary">Afficher le bilan</Button></form></Card>
    <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">{[
      ['Prévu publié', attendanceDuration(data.totals.expectedMinutes), `${data.totals.unpublishedDays} journée(s) sans prévu publié`],
      ['Travail enregistré', duration(data.totals.workedMilliseconds), `${duration(data.totals.approvedMilliseconds)} validées · ${data.totals.approvedDays} journée(s)`],
      ['Pauses enregistrées', duration(data.totals.breakMilliseconds), 'Segments terminés'],
      ['Écart comparable', signed(data.totals.deltaMinutes), `${data.totals.comparableDays} journée(s) complètes avec prévu`],
    ].map(([title, value, note]) => <Card key={title} className="space-y-2"><p className="text-sm text-muted">{title}</p><p className="text-2xl font-semibold tabular-nums">{value}</p><p className="text-xs text-muted">{note}</p></Card>)}</div>
    <Alert level="info">{data.totals.openDays} journée(s) ouverte(s) : {duration(data.totals.provisionalMilliseconds)} supplémentaires estimées à la dernière lecture, exclues du temps enregistré. {data.totals.unknownDays} journée(s) échue(s) sans temps réalisé connu, dont {data.totals.missingDays} service(s) terminé(s) sans aucun pointage ; elles ne sont ni des zéros validés ni des absences. Repos et jours à venir n’y figurent pas. Les écarts excluent les journées incomplètes ou sans prévu.</Alert>
    <Card className="space-y-4"><h2 className="font-semibold">{data.scope === 'self' ? 'Ma période' : `${data.peopleCount} personnes · total de toute l’équipe`}</h2><p className="text-xs text-muted">Les totaux portent sur toutes les personnes de la sélection, quelle que soit la page affichée. {data.totals.pendingDays} journée(s) avec correction en attente · {data.totals.incompleteDays} chronologie(s) incohérente(s).</p>
      {!data.rows.length ? <p className="text-sm text-muted">Aucune personne ni trace sur cette période.</p> : <div className="overflow-x-auto"><table className="w-full text-sm"><thead><tr className="text-left border-b border-line"><th className="py-2 pr-3">Personne</th><th className="pr-3">Prévu</th><th className="pr-3">Enregistré</th><th className="pr-3">Pauses</th><th className="pr-3">Écart comparable</th><th>Suivi</th></tr></thead><tbody>{data.rows.map((row) => <tr key={row.userId} className="border-b border-line align-top"><th className="py-3 pr-3 text-left font-medium">{row.name}</th><td className="py-3 pr-3 whitespace-nowrap">{attendanceDuration(row.totals.expectedMinutes)}<p className="text-xs text-muted">{row.totals.unpublishedDays} non publié(s)</p></td><td className="py-3 pr-3 whitespace-nowrap">{duration(row.totals.workedMilliseconds)}<p className="text-xs text-muted">{duration(row.totals.approvedMilliseconds)} validées</p></td><td className="py-3 pr-3 whitespace-nowrap">{duration(row.totals.breakMilliseconds)}</td><td className="py-3 pr-3 whitespace-nowrap">{signed(row.totals.deltaMinutes)}<p className="text-xs text-muted">{row.totals.comparableDays} jour(s)</p></td><td className="py-3"><details><summary className="cursor-pointer text-primary-ink">{row.totals.approvedDays} validée(s) · {row.totals.openDays} ouverte(s) · {row.totals.unknownDays} inconnue(s)</summary><ul className="mt-2 space-y-2">{row.days.map((day) => <li key={day.date}><Link href={`/pointage?${new URLSearchParams({ teamId, userId: row.userId, date: day.date })}#journee`} className="text-primary-ink underline">{formatShortFr(day.date)}</Link><span className="text-xs text-muted"> · {day.unknownDays ? 'Réalisé inconnu' : `${duration(day.workedMilliseconds)} enregistrées`}{day.approvedDays ? ' · Validée' : day.openDays ? ` · Ouverte (+${duration(day.provisionalMilliseconds)} provisoires)` : day.knownDays ? ' · À valider' : ''}{day.pendingDays ? ' · Correction en attente' : ''}</span></li>)}</ul></details></td></tr>)}</tbody></table></div>}
      {data.pages > 1 && <nav aria-label="Pages du bilan" className="flex justify-between gap-3 text-sm">{data.page > 1 ? <Link href={href(data.page - 1)} className="text-primary-ink underline">Précédente</Link> : <span />}<span>Page {data.page} sur {data.pages}</span>{data.page < data.pages ? <Link href={href(data.page + 1)} className="text-primary-ink underline">Suivante</Link> : <span />}</nav>}
    </Card><p className="text-xs text-muted">Lecture du {new Intl.DateTimeFormat('fr-FR', { dateStyle: 'short', timeStyle: 'short', timeZone: actor.timezone }).format(new Date(data.asOf))}. Les journées suivent le fuseau de leurs sources ; les services de nuit restent rattachés à leur date de début. Les soldes de congés et la paie ne sont pas modifiés.</p>
  </div>;
}
