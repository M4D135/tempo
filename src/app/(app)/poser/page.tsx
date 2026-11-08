import { directLeaveReason } from '@/server/domain/direct-leave';
import { getFreshEffectivePermissions } from '@/server/acl/engine';
import { listTeamManagerIdsForUserPeriod } from '@/server/services/team-scope';
import { BalancePeriodNote } from '@/components/balance-period-note';
import { organizationLeavePeriod } from '@/server/services/leave-period';
import type { Metadata } from 'next';
import Link from 'next/link';
import { getPersonalFeatureState } from '@/server/services/personal-features';
import { redirect } from 'next/navigation';
import { requirePageUser } from '@/server/auth';
import { db } from '@/server/db';
import { getBalances } from '@/server/services/balances';
import { todayISO } from '@/lib/dates';
import { Alert, PageHeader } from '@/components/ui';
import { LeaveWizard, type WizardInitial, type WizardLeaveType } from './wizard';
import { checkPermission } from '@/server/acl/engine';
import { isTransferredOnOffboard } from '@/server/domain/private-reason';

export const metadata: Metadata = { title: 'Poser un congé' };

export default async function NewLeavePage({
  searchParams,
}: {
  searchParams: Promise<{ reprise?: string; start?: string; end?: string; startPart?: string; endPart?: string }>;
}) {
  const user = await requirePageUser();
  const balancePeriod = await organizationLeavePeriod(db, user.organizationId);
  const balanceDate = todayISO(balancePeriod.timezone);
  if (!(await checkPermission(user.id, 'request.create.self'))) redirect('/accueil');
  const features = await getPersonalFeatureState(user.organizationId, user.id);
  if (!features.enabled.leave_requests) return <div className="space-y-5"><PageHeader title="Poser un congé" /><Alert level="info">Les nouvelles demandes et les reprises de brouillon sont désactivées pour votre périmètre. Les demandes existantes restent consultables, annulables et traitables. Une demande de modification peut être annulée tant que le module est arrêté.</Alert><Link href="/mes-conges" className="text-primary-ink underline">Consulter mes demandes</Link></div>;
  const { reprise, start, end, startPart, endPart } = await searchParams;

  const [types, balances, colleagues, policies] = await Promise.all([
    db.leaveType.findMany({
      where: { organizationId: user.organizationId, active: true },
      orderBy: { sortOrder: 'asc' },
    }),
    getBalances(user.id, balanceDate, undefined, user.organizationId),
    db.user.findMany({
      where: {
        organizationId: user.organizationId,
        status: 'ACTIVE',
        id: { not: user.id },
        primaryTeamId: user.primaryTeamId ?? undefined,
      },
      orderBy: { firstName: 'asc' },
    }),
    db.leavePolicy.findMany({
      where: {
        active: true,
        leaveType: { organizationId: user.organizationId },
      },
    }),
  ]);

  const balanceByType = new Map(balances.map((b) => [b.leaveType.id, b.summary.available]));
  const policyByType = new Map(policies.map((p) => [p.leaveTypeId, p]));

  const wizardTypes: WizardLeaveType[] = types.map((t) => {
    const policy = policyByType.get(t.id);
    const hints: string[] = [];
    if (policy?.minimumNoticeDays) hints.push(`Prévenance ${policy.minimumNoticeDays} j`);
    if (policy?.maximumConsecutiveDays) hints.push(`Max ${Number(policy.maximumConsecutiveDays)} j consécutifs`);
    if (policy?.allowNegative && Number(policy.negativeLimit) > 0) hints.push(`Découvert autorisé ${Number(policy.negativeLimit)} j`);
    return {
      id: t.id,
      code: t.code,
      label: t.label,
      description: t.description,
      color: t.color,
      requiresBalance: t.requiresBalance,
      available: balanceByType.get(t.id) ?? (t.requiresBalance ? 0 : null),
      privacyLevel: t.privacyLevel,
      hints,
    };
  });

  // Reprise d'un brouillon ou d'une demande à modifier
  let initial: WizardInitial | undefined;
  if (reprise) {
    const existing = await db.leaveRequest.findFirst({
      where: { id: reprise, organizationId: user.organizationId },
      include: { events: { select: { type: true } } },
    });
    if (existing && existing.userId === user.id && (existing.status === 'DRAFT' || existing.status === 'CHANGES_REQUESTED')) {
      // Une demande réattribuée par l'ancien offboarding porte les textes du
      // partant : son nouveau titulaire les lit comme un tiers, la reprise ne
      // les lui rend donc pas (relecture du constat R3).
      const inheritedTexts = isTransferredOnOffboard(existing.events.map((event) => event.type));
      initial = {
        requestId: existing.id,
        leaveTypeId: existing.leaveTypeId,
        startDate: existing.startDate,
        endDate: existing.endDate,
        startPart: existing.startPart,
        endPart: existing.endPart,
        backupUserId: existing.backupUserId ?? undefined,
        ...(inheritedTexts ? { inheritedTexts: true } : {
          publicComment: existing.publicComment ?? undefined,
          privateReason: existing.privateReason ?? undefined,
          handoverNote: existing.handoverNote ?? undefined,
        }),
      };
    }
  } else if (
    start && end && /^\d{4}-\d{2}-\d{2}$/.test(start) && /^\d{4}-\d{2}-\d{2}$/.test(end) && end >= start
  ) {
    const validParts = ['FULL', 'MORNING', 'AFTERNOON'] as const;
    const parsedStartPart = validParts.find((part) => part === startPart) ?? 'FULL';
    const parsedEndPart = validParts.find((part) => part === endPart) ?? 'FULL';
    initial = { startDate: start, endDate: end, startPart: parsedStartPart, endPart: parsedEndPart };
  }

  // Exemption de pré-validation relue en base (un DENY la retire) et
  // destinataires de l'information, annoncés avant l'envoi.
  const directApproval = !!directLeaveReason(user.autoApprove, await getFreshEffectivePermissions(user.id));
  let directInformed: string | undefined;
  if (directApproval) {
    const manager = user.managerId
      ? await db.user.findFirst({
          where: { id: user.managerId, organizationId: user.organizationId, status: 'ACTIVE', deletedAt: null },
          select: { id: true, firstName: true, lastName: true, displayName: true },
        })
      : null;
    const teamManagers = (await listTeamManagerIdsForUserPeriod({
      organizationId: user.organizationId,
      userId: user.id,
      period: { start: balanceDate, end: balanceDate },
    })).filter((id) => id !== user.id && id !== manager?.id);
    directInformed = manager && manager.id !== user.id
      ? `${manager.displayName ?? `${manager.firstName} ${manager.lastName}`} (votre N+1)${teamManagers.length > 0 ? ' et les responsables de vos équipes reçoivent' : ' reçoit'} une information, sans action à faire.`
      : `Faute de responsable hiérarchique (N+1), ${teamManagers.length > 0 ? 'les responsables de vos équipes et ' : ''}les autres administrateurs de l’organisation reçoivent une information, sans action à faire.`;
  }

  return (
    <div className="space-y-6">
      <PageHeader
        title={initial?.requestId ? 'Reprendre la demande' : 'Poser un congé'}
        subtitle="Tempo prépare le planning d’équipe. La décision définitive reste enregistrée dans l’outil officiel RH."
      />
      <BalancePeriodNote date={balanceDate} config={balancePeriod.config} />
      <LeaveWizard
        directApproval={directApproval}
        directInformed={directInformed}
        assistanceEnabled={features.enabled.leave_assistance}
        handoversEnabled={features.enabled.handovers}
        today={todayISO(user.timezone)}
        firstName={user.firstName}
        leaveTypes={wizardTypes}
        colleagues={colleagues.map((c) => ({ id: c.id, name: c.displayName ?? `${c.firstName} ${c.lastName}` }))}
        initial={initial}
      />
    </div>
  );
}
