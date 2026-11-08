import type { Metadata } from 'next';
import Link from 'next/link';
import { requirePageUser } from '@/server/auth';
import { getTeamAttendanceNow } from '@/server/services/team-attendance-now';
import { getAttendanceReviewQueue } from '@/server/services/attendance-review-queue';
import { DomainError } from '@/server/services/errors';
import { AttendanceError } from '@/server/domain/attendance';
import { Alert, Card, PageHeader } from '@/components/ui';
import { TeamNowBoard } from './team-now-board';
import { AttendanceReviewPanel } from './attendance-review-panel';

export const metadata: Metadata = { title: 'Suivi d’équipe' };
export default async function TeamNowPage({ searchParams }: { searchParams: Promise<{ teamId?: string; reviewFrom?: string; reviewTo?: string; reviewType?: string; reviewQuery?: string; reviewPage?: string }> }) {
  const actor = await requirePageUser();
  const { teamId, reviewFrom, reviewTo, reviewType, reviewQuery, reviewPage } = await searchParams;
  const now = new Date();
  const result = await getTeamAttendanceNow(actor, teamId, now).then((state) => ({ state })).catch((error: unknown) => {
    if (!(error instanceof DomainError || error instanceof AttendanceError)) throw error;
    return { error: error.message };
  });
  if ('error' in result) return <div className="space-y-5"><PageHeader title="Suivi d’équipe" subtitle="Situation constatée et planning de l’équipe." /><Alert level="warning">{result.error}</Alert><Link href="/pointage" className="text-primary-ink underline text-sm">Ouvrir le suivi par journée</Link></div>;
  if (!result.state.features.attendance_review) return <TeamNowBoard state={result.state} />;
  const review = await getAttendanceReviewQueue(actor, { teamId: result.state.team.id, from: reviewFrom, to: reviewTo, type: reviewType, query: reviewQuery, page: reviewPage }, now)
    .then((data) => ({ data })).catch((error: unknown) => {
      if (!(error instanceof DomainError || error instanceof AttendanceError)) throw error;
      return { error: error.message };
    });
  const reviewQueue = 'data' in review ? <AttendanceReviewPanel data={review.data} /> : <Card id="pointages-a-examiner" className="space-y-3 scroll-mt-24"><h2 className="font-semibold">Pointages à examiner</h2><Alert level="warning">{review.error}</Alert><Link className="text-sm text-primary-ink underline" href={`/equipe-maintenant?teamId=${encodeURIComponent(result.state.team.id)}#pointages-a-examiner`}>Revenir aux 30 derniers jours</Link></Card>;
  return <TeamNowBoard state={result.state} reviewQueue={reviewQueue} />;
}
