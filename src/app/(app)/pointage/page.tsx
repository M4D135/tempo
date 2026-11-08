import { ATTENDANCE_LONG_SESSION_MINUTES } from '@/server/domain/attendance-review-queue';
import { AttendanceError } from '@/server/domain/attendance';
import { randomUUID } from 'node:crypto';
import type { Metadata } from 'next';
import { cookies } from 'next/headers';
import Link from 'next/link';
import { CalendarDays, ChevronRight, Users } from 'lucide-react';
import { formatLongFr } from '@/lib/dates';
import { requirePageUser } from '@/server/auth';
import { attendanceWorkspace, getCurrentAttendanceClock } from '@/server/services/attendance';
import { Button, Card, PageHeader, Alert } from '@/components/ui';
import { AttendanceForm } from './attendance-form';
import { attendanceAction } from './actions';
import { CorrectionEditor } from './correction-editor';
import { PersonalClock } from './personal-clock';
import { PrivacyNoticeHint } from '@/components/privacy-notice-hint';
import { privacyNoticeCookieName } from '@/lib/privacy-notice';
import { getLegalTextLinksForOrganization } from '@/server/services/legal-texts';
import { AttendanceMetric, AttendanceTimeline, attendanceDuration as duration, attendanceInstant, attendanceLabels as labels, attendanceVariances as variances } from './attendance-display';

export const metadata: Metadata = { title: 'Badgeuse' };
const control = 'min-w-0 w-full border border-line bg-raised rounded-control px-3 py-2 text-sm';
function Hidden({ name, value }: { name: string; value: string | number }) { return <input type="hidden" name={name} value={value} />; }

type AttendancePageProps = { searchParams: Promise<{ teamId?: string; date?: string; userId?: string; vue?: string }> };
export default async function AttendancePage(props: AttendancePageProps) {
  try { return await AttendancePageContent(props); }
  catch (error) {
    if (!(error instanceof AttendanceError) || error.code !== 'invalid_correction_source') throw error;
    return <div className="space-y-5"><PageHeader title="Badgeuse" /><Alert level="warning">{error.message}</Alert></div>;
  }
}

async function AttendancePageContent({ searchParams }: AttendancePageProps) {
  const actor = await requirePageUser();
  const query = await searchParams;
  const state = await attendanceWorkspace(actor, query.teamId, query.date, query.userId, { includeOverview: query.vue === 'equipe' });
  const day = state.day;
  const own = state.userId === actor.id;
  const canReview = state.managed.some((t) => t.id === state.teamId) && !own;
  const selectedTeam = state.teams.find((team) => team.id === state.teamId);
  const managesTeam = state.managed.some((team) => team.id === state.teamId);
  const teamView = query.vue === 'equipe' && managesTeam;
  const selectedPerson = state.people.find((person) => person.id === state.userId);
  const clock = own && !teamView && state.teamId ? await getCurrentAttendanceClock(actor, state.teamId) : null;
  const fmt = (at: number) => attendanceInstant(at, day?.timeZone ?? actor.timezone);
  // Constat R3 : lien discret vers l'information sur les données, tant qu'il n'a pas été vu.
  const privacyLink = (await getLegalTextLinksForOrganization(actor.organizationId)).find((link) => link.kind === 'privacy');
  // Relecture de la vague 3 : l'état « vu » est lu ici pour rendre la note dès
  // le HTML, sans décaler la badgeuse après l'hydratation.
  const privacySeen = privacyLink ? (await cookies()).get(privacyNoticeCookieName(privacyLink.href))?.value === privacyLink.updatedAt : true;
  return <div className="space-y-6">
    <PageHeader title="Badgeuse" subtitle="Votre service, vos pauses et votre journée. Chaque action est confirmée avec l’heure du serveur." actions={state.managed.length > 0 && <Link href={`/equipe-maintenant${state.teamId ? `?teamId=${encodeURIComponent(state.teamId)}` : ''}`} className="inline-flex min-h-10 items-center gap-2 rounded-control border border-line bg-raised px-3 text-sm font-medium text-primary-ink"><Users className="h-4 w-4" aria-hidden />Suivi d’équipe<ChevronRight className="h-4 w-4" aria-hidden /></Link>} />
    {privacyLink && <PrivacyNoticeHint href={privacyLink.href} version={privacyLink.updatedAt} initiallySeen={privacySeen} returnTo="/pointage" />}
    {!state.teams.length ? <Card><h2 className="font-semibold">Aucune équipe de pointage disponible</h2><p className="mt-2 text-sm text-muted">Votre responsable peut vérifier votre rattachement et les paramètres de votre équipe.</p></Card> : <>
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <form className="flex min-w-0 flex-wrap items-end gap-2" method="get" aria-label="Choisir mon équipe">
          <label className="grid min-w-0 flex-1 gap-1 text-sm sm:w-64 sm:flex-none">Équipe<select name="teamId" defaultValue={state.teamId ?? ''} className={control}>{state.teams.map((team) => <option key={team.id} value={team.id}>{team.name}</option>)}</select></label>
          {teamView && <Hidden name="vue" value="equipe" />}<Button type="submit" variant="secondary">Choisir</Button>
        </form>
        {managesTeam && <nav aria-label="Vues du pointage" className="flex flex-wrap gap-2 text-sm">
          <Link href={`/pointage?teamId=${encodeURIComponent(state.teamId!)}`} aria-current={!teamView && own ? 'page' : undefined} className={`rounded-control px-3 py-2 ${!teamView && own ? 'bg-primary-soft font-semibold text-primary-ink' : 'text-muted hover:text-fg'}`}>Ma badgeuse</Link>
          <Link href={`/pointage?teamId=${encodeURIComponent(state.teamId!)}&date=${state.date}&vue=equipe`} aria-current={teamView ? 'page' : undefined} className={`rounded-control px-3 py-2 ${teamView ? 'bg-primary-soft font-semibold text-primary-ink' : 'text-muted hover:text-fg'}`}>Bilan de l’équipe</Link>
        </nav>}
      </div>
      {state.teamId && <Link href={`/pointage/bilan?teamId=${encodeURIComponent(state.teamId)}${teamView ? "&vue=team" : ""}`} className="inline-flex min-h-10 items-center text-sm text-primary-ink underline">Bilan par semaine ou par mois</Link>}
      {clock && <PersonalClock key={clock.teamId} clock={clock} initialEventId={randomUUID()} action={attendanceAction} viewedDate={state.date} />}
      {!own && <Alert level="info">Vous consultez le pointage de <strong>{selectedPerson?.firstName} {selectedPerson?.lastName}</strong>. <Link href={`/pointage?teamId=${encodeURIComponent(state.teamId!)}`} className="underline">Revenir à ma badgeuse</Link>.</Alert>}
      <Card className="space-y-4" aria-label="Choisir la journée consultée">
        <div><h2 className="flex items-center gap-2 font-semibold"><CalendarDays aria-hidden className="h-4 w-4 text-muted" />{teamView && managesTeam ? 'Bilan de l’équipe' : 'Consulter une journée'}</h2><p className="mt-1 text-sm text-muted">{teamView && managesTeam ? 'Prévu, réalisé et corrections pour une date choisie.' : 'Consultez les horaires enregistrés et proposez une correction si nécessaire.'}</p></div>
        <form className="grid items-end gap-3 sm:flex sm:flex-wrap" method="get">
          <Hidden name="teamId" value={state.teamId!} />{teamView && <Hidden name="vue" value="equipe" />}
          <label className="grid min-w-0 gap-1 text-sm">Journée<input type="date" name="date" defaultValue={state.date} className={control} required /></label>
          {!teamView && state.people.length > 0 && <label className="grid min-w-0 gap-1 text-sm">Personne<select name="userId" defaultValue={state.userId} className={control}><option value={actor.id}>Mon pointage</option>{state.people.filter((person) => person.id !== actor.id).map((person) => <option value={person.id} key={person.id}>{person.firstName} {person.lastName}</option>)}</select></label>}
          <Button type="submit" variant="secondary">Afficher</Button>
        </form>
      </Card>
      {teamView && managesTeam && <Card className="space-y-3" aria-label="Bilan de l’équipe">
        <h2 className="font-semibold">{selectedTeam?.name} · {formatLongFr(state.date)}</h2>
        <p className="text-sm text-muted">Un pointage manquant est signalé seulement si un horaire publié prévoit du travail. Une correction attend une décision distincte.</p>
        {!state.overview.length ? <p className="text-sm text-muted">Aucune personne à suivre pour cette journée.</p> : <div className="overflow-x-auto"><table className="w-full text-sm"><thead><tr className="border-b border-line text-left"><th className="py-2 pr-3">Personne</th><th className="pr-3">Prévu</th><th className="pr-3">Réalisé</th><th>Suivi</th></tr></thead><tbody>{state.overview.map((row) => <tr key={row.userId} className="border-b border-line"><td className="py-3 pr-3"><Link className="text-primary-ink underline" href={`/pointage?teamId=${encodeURIComponent(state.teamId!)}&date=${state.date}&userId=${encodeURIComponent(row.userId)}#journee`}>{row.name}</Link></td><td className="whitespace-nowrap pr-3">{row.expectedMinutes === null ? 'Non publié' : duration(row.expectedMinutes)}</td><td className="whitespace-nowrap pr-3">{duration(row.actualMinutes)}</td><td>{row.pendingCorrections ? 'Correction en attente · ' : ''}{row.approved ? 'Validée · ' : ''}{variances[row.status]}</td></tr>)}</tbody></table></div>}
      </Card>}
      {!teamView && day && <div id="journee" className="scroll-mt-24 space-y-5" role="region" aria-label="Journée consultée">
        <Card className="space-y-4">
          <div><h2 className="text-lg font-semibold">Journée du {formatLongFr(state.date)}</h2><p className="mt-1 text-sm text-muted">{own ? 'Mon pointage' : `${selectedPerson?.firstName ?? ''} ${selectedPerson?.lastName ?? ''}`} · {selectedTeam?.name} · fuseau {day.timeZone}</p></div>
          <div className="grid gap-3 sm:grid-cols-3">
            <AttendanceMetric label="Temps travaillé enregistré" value={duration(day.variance.actualMinutes)} detail={day.analysis.state !== 'OUTSIDE' ? 'Segments terminés uniquement' : 'Durée de la journée'} />
            <AttendanceMetric label="Durée prévue" value={day.expected.expectedMinutes === null ? 'Non publiée' : duration(day.expected.expectedMinutes)} detail="Planning publié, absences déduites" />
            <AttendanceMetric label="Pauses enregistrées" value={duration(day.analysis.breakMilliseconds / 60_000)} detail={day.analysis.state === 'BREAK' ? 'Pauses terminées uniquement' : undefined} />
          </div>
          <p className="text-sm">{variances[day.variance.status]}</p>
          {day.analysis.state !== 'OUTSIDE' && <Alert level="info">Cette journée contient un service ouvert. Les segments en cours ne sont pas inclus dans ces durées enregistrées. {own && clock?.workDate === state.date ? 'La Badgeuse en haut affiche leur estimation provisoire.' : 'Vérifiez la sortie avant de proposer une correction.'}</Alert>}
          {day.approval && <Alert level={day.approval.current ? 'success' : 'warning'}>{day.approval.current ? 'Journée validée par un responsable.' : 'Validation dépassée : les horaires, règles ou pointages ont changé.'}</Alert>}
          <div><h3 className="mb-1 text-sm font-semibold">Chronologie</h3><AttendanceTimeline points={day.analysis.points} timeZone={day.timeZone} /></div>
          <p className="text-xs text-muted">Les durées sont affichées à la minute écoulée. Les horodatages précis et les enregistrements d’origine sont conservés.</p>
          {day.corrections.some((correction) => correction.status === 'APPROVED') && <details className="rounded-control border border-line p-3"><summary className="cursor-pointer text-sm font-medium">Enregistrements d’origine conservés</summary><ul className="mt-3 space-y-2">{day.raw.map((point) => <li key={point.id} className="text-sm">{labels[point.kind]} · {fmt(point.at)} · {point.source === 'WEB' ? 'Web' : 'Source historique'}</li>)}</ul></details>}
        </Card>
        {own && !day.featureActions.canRequestCorrection && <Alert level="info">Les nouvelles propositions de correction sont désactivées pour cette journée. Les demandes déjà transmises restent consultables et traitables.</Alert>}
        {canReview && !day.featureActions.canApproveDay && <Alert level="info">La validation de nouvelles journées est désactivée. Vous pouvez toujours traiter les corrections déjà reçues.</Alert>}
        {day.corrections.map((c) => <Card key={c.id} className="space-y-3"><h2 className="font-semibold">Correction {c.status === 'PENDING' ? 'en attente' : c.status === 'APPROVED' ? 'approuvée' : c.status === 'WITHDRAWN' ? 'retirée' : 'refusée'}</h2><p className="whitespace-pre-wrap text-sm">{c.reason}</p><ul>{c.proposedPunches.map((p, i) => <li key={i} className="text-sm">{labels[p.kind]} · {fmt(p.at)}</li>)}</ul>{c.reviewComment && <p className="text-sm whitespace-pre-wrap">Réponse : {c.reviewComment}</p>}{own && c.status === 'PENDING' && <AttendanceForm action={attendanceAction}><Hidden name="operation" value="withdraw" /><Hidden name="correctionId" value={c.id} /><Hidden name="version" value={c.version} /><Button variant="secondary">Retirer ma proposition</Button></AttendanceForm>}{canReview && c.status === 'PENDING' && <AttendanceForm action={attendanceAction}><Hidden name="operation" value="review" /><Hidden name="correctionId" value={c.id} /><Hidden name="version" value={c.version} /><Hidden name="fingerprint" value={day.fingerprint} /><label className="grid gap-1 text-sm">Commentaire de décision<textarea name="comment" maxLength={2000} className={control} /></label><div className="flex flex-wrap gap-2"><Button name="decision" value="approve" disabled={c.sourceFingerprint !== day.fingerprint}>Approuver la correction</Button><Button name="decision" value="reject" variant="secondary">Refuser la correction</Button></div>{c.sourceFingerprint !== day.fingerprint && <p className="text-sm text-warning">Les sources ont changé : refusez cette proposition, puis demandez une nouvelle correction.</p>}</AttendanceForm>}</Card>)}
        {own && day.featureActions.canRequestCorrection && !day.corrections.some((c) => c.status === 'PENDING') && (day.policy?.attendanceEnabled || day.raw.length > 0) && <Card id="correction" className="scroll-mt-24"><details><summary className="font-semibold cursor-pointer">Proposer une correction justifiée</summary><AttendanceForm action={attendanceAction} guardUnsaved className="space-y-3 mt-4"><Hidden name="operation" value="correction" /><Hidden name="teamId" value={state.teamId!} /><Hidden name="workDate" value={state.date} /><Hidden name="fingerprint" value={day.fingerprint} /><p className="text-sm text-muted">Indiquez toute la journée corrigée, dans l’ordre, dans le fuseau {day.timeZone}. Retirer toutes les lignes propose zéro réalisé. Les heures ambiguës du changement d’heure sont refusées.</p><CorrectionEditor key={`${state.teamId}:${state.userId}:${state.date}:${day.fingerprint}`} date={state.date} timeZone={day.timeZone} initialPoints={day.analysis.points} plannedStartAt={day.expected.plannedStartAt?.toISOString()} plannedEndAt={day.expected.plannedEndAt?.toISOString()} /><label className="grid gap-1 text-sm">Justification<textarea name="reason" required minLength={3} maxLength={2000} className={control} /></label><Button>Transmettre au responsable</Button></AttendanceForm></details></Card>}
        {canReview && day.featureActions.canApproveDay && <AttendanceForm action={attendanceAction}><Hidden name="operation" value="approve-day" /><Hidden name="teamId" value={state.teamId!} /><Hidden name="userId" value={state.userId} /><Hidden name="workDate" value={state.date} /><Hidden name="fingerprint" value={day.fingerprint} /><Hidden name="version" value={day.approval?.version ?? 0} />{day.analysis.workedMilliseconds > ATTENDANCE_LONG_SESSION_MINUTES * 60_000 && <label className="flex items-start gap-2 text-sm"><input type="checkbox" name="confirmLongSession" className="mt-1" /><span>Cette journée dépasse {ATTENDANCE_LONG_SESSION_MINUTES / 60} heures : j’ai vérifié qu’il ne s’agit pas d’une sortie oubliée et je la valide telle quelle.</span></label>}<Button disabled={day.variance.status === 'DISABLED' || !day.analysis.complete || day.corrections.some((c) => c.status === 'PENDING') || day.approval?.current}>Valider cette journée</Button><p className="text-sm text-muted">Cette validation constate les durées et écarts affichés. Elle n’applique aucune règle de paie.</p></AttendanceForm>}
      </div>}
      {!teamView && !day && <Card><p className="text-sm text-muted">Aucune journée personnelle accessible dans cette équipe pour cette date. Vous pouvez choisir une autre personne ou consulter le bilan de l’équipe.</p></Card>}
    </>}
  </div>;
}
