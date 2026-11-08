import type { Metadata } from 'next';
import Link from 'next/link';
import { ClipboardPlus } from 'lucide-react';
import { Card, EmptyState, PageHeader, StatusBadge, type Status } from '@/components/ui';
import { formatDaysFr, formatRangeFr, todayISO, isValidISODate } from '@/lib/dates';
import { db } from '@/server/db';
import { getEffectivePermissions } from '@/server/acl/engine';
import { canRecordLeaveType, isObservedLeaveType, recordingRights } from '@/server/domain/team-recording';
import { listRecentTeamRecordings, listRecordableAbsenceMembers } from '@/server/services/leave-requests';
import { TeamAbsenceRecordingForm } from './recording-form';
import { requirePagePermission } from '@/server/page-guards';

export const metadata: Metadata = { title: 'Poser un congé pour un collaborateur' };

export default async function TeamAbsenceRecordingPage({ searchParams }: { searchParams: Promise<{ personne?: string; debut?: string; fin?: string }> }) {
  const params = await searchParams;
  const actor = await requirePagePermission('request.record.team');
  const [members, allTypes, permissions, recent] = await Promise.all([
    listRecordableAbsenceMembers(actor),
    db.leaveType.findMany({
      where: {
        organizationId: actor.organizationId,
        active: true,
      },
      orderBy: { sortOrder: 'asc' },
      select: { id: true, label: true, code: true, requiresBalance: true },
    }),
    getEffectivePermissions(actor.id),
    listRecentTeamRecordings(actor),
  ]);
  // L'interface ne fait que masquer : le serveur refait ce contrôle à
  // l'aperçu et à l'enregistrement.
  const rights = recordingRights(permissions);
  const leaveTypes = allTypes.filter((type) => canRecordLeaveType(rights, type));
  const hiddenDebitingTypes = allTypes.length - leaveTypes.length;

  return (
    <div className="space-y-6">
      <PageHeader
        backHref="/calendrier"
        backLabel="Calendrier"
        title="Poser un congé ou une absence pour un collaborateur"
        subtitle="Enregistrez directement, sans pré-validation, un congé ou une absence pour un membre de votre périmètre. Vérifiez la saisie, puis confirmez."
      />

      {members.length > 0 ? (
        <TeamAbsenceRecordingForm
          members={members.map((member) => ({
            id: member.id,
            name: member.name,
            teamNames: member.teamNames,
          }))}
          leaveTypes={leaveTypes.map((type) => ({
            id: type.id,
            label: type.label,
            code: type.code,
            requiresBalance: type.requiresBalance,
            observed: isObservedLeaveType(type),
          }))}
          hiddenDebitingTypes={hiddenDebitingTypes}
          today={todayISO(actor.timezone)}
          initialMember={members.some((member) => member.id === params.personne) ? params.personne : undefined}
          initialStart={typeof params.debut === 'string' && isValidISODate(params.debut) ? params.debut : undefined}
          initialEnd={typeof params.fin === 'string' && isValidISODate(params.fin) ? params.fin : undefined}
        />
      ) : (
        <EmptyState
          icon={<ClipboardPlus className="h-6 w-6 text-faint" aria-hidden />}
          title="Aucun membre disponible pour cette saisie"
          description="Cette liste suit vos responsabilités (rattachement direct ou équipe dont vous êtes responsable) et les fonctionnalités activées pour l’équipe principale de chaque personne. Les absences déjà enregistrées restent consultables dans le calendrier."
        />
      )}

      <Card className="max-w-3xl space-y-3" aria-labelledby="recent-recordings">
        <h2 id="recent-recordings" className="font-semibold">Vos dernières saisies</h2>
        {recent.length === 0 ? (
          <p className="text-sm text-muted">Aucune saisie ces 90 derniers jours. Les absences que vous enregistrez apparaîtront ici pour les retrouver ou les annuler.</p>
        ) : (
          <ul className="divide-y divide-line">
            {recent.map((item) => (
              <li key={item.id}>
                <Link
                  href={`/validations/${item.id}`}
                  className="flex flex-wrap items-center justify-between gap-2 py-2.5 rounded-control hover:bg-sunken/40 focus-visible:bg-sunken/40"
                >
                  <span className="min-w-0">
                    <span className="block text-sm font-medium break-words">{item.personName} — {item.leaveTypeLabel}</span>
                    <span className="block text-xs text-muted first-letter:uppercase">{formatRangeFr(item.startDate, item.endDate)} · {formatDaysFr(item.chargedDays)}</span>
                  </span>
                  <StatusBadge status={item.status as Status} context="leave" />
                </Link>
              </li>
            ))}
          </ul>
        )}
        <p className="text-xs text-muted">Ouvrez une saisie pour voir sa chronologie ou l’annuler en indiquant un motif.</p>
      </Card>
    </div>
  );
}
