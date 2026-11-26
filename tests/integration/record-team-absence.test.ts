import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { LeaveType, Organization, Team, User } from '@/generated/prisma/client';
import { db } from '@/server/db';
import { addDays, isoWeekday, todayISO } from '@/lib/dates';
import {
  canCancelRecordedAbsence,
  canViewRequest,
  cancelRecordedAbsence,
  createRequest,
  previewTeamAbsence,
  recordTeamAbsence,
  requestCancellation,
  simulateRequest,
  submitRequest,
} from '@/server/services/leave-requests';
import { requestShortening } from '@/server/services/shortening';
import { ensureAccount, postTransaction, summarizeAccount } from '@/server/services/balances';
import { withSerializable } from '@/server/services/transactions';
import { withTestLedgerCleanup } from '../helpers/test-db-cleanup';
import { saturdayMarkers, yearsAroundToday } from '../helpers/holiday-years';

const RUN = randomUUID();
const hasDb = !!process.env.DATABASE_URL;
const FULL = 'FULL' as const;
const MORNING = 'MORNING' as const;

type PersonData = { managerId?: string; primaryTeamId?: string; status?: 'DISABLED'; deletedAt?: Date; autoApprove?: boolean; role?: 'MANAGER' | 'ADMIN' };

function workingDay(offset: number): string {
  let day = addDays(todayISO(), offset);
  while (isoWeekday(day) > 5) day = addDays(day, 1);
  return day;
}

function twoWorkingDays(offset: number): { start: string; end: string } {
  const start = workingDay(offset);
  let end = addDays(start, 1);
  while (isoWeekday(end) > 5) end = addDays(end, 1);
  return { start, end };
}

// Horloge figée (Date seule) pour tout le fichier : de J-4 à J+70, les jours visés
// restent dans l'exercice de DAY, quel que soit le jour d'exécution. Sans elle, fin
// novembre, J+50 tombait sur l'exercice suivant, jamais alimenté ici. Le calendrier
// synthétique suit la date figée (yearsAroundToday).
const FROZEN_NOW = new Date('2026-03-02T10:00:00Z');
let DAY = '';
let NEAR_DAY = '';
let MAX = { start: '', end: '' };
let YEAR = 0;

async function requestCountFor(userId: string): Promise<number> {
  return db.leaveRequest.count({ where: { userId } });
}

async function ledgerForRequest(requestId: string) {
  const rows = await db.leaveBalanceTransaction.findMany({ where: { requestId }, select: { type: true, quantity: true } });
  return rows.map((row) => ({ type: row.type, quantity: Number(row.quantity) }));
}

async function allocate(userId: string, leaveTypeId: string, year: number, quantity: number) {
  await withSerializable(async (tx) => {
    const account = await ensureAccount(tx, userId, leaveTypeId, year);
    await postTransaction(tx, { accountId: account.id, type: 'ALLOCATION', quantity, effectiveDate: account.periodStart, reason: 'Allocation de test' });
  });
}

describe.skipIf(!hasDb)('saisie manager/admin, exemptions ACL et soldes Tempo (DB réelle)', () => {
  let organization: Organization;
  let foreignOrganization: Organization;
  let manager: User;
  let admin: User;
  let employee: User;
  let trusted: User;
  let deniedRecordActor: User;
  let deniedApproveActor: User;
  let directReport: User;
  let managedTeamMember: User;
  let ruleEditorTeamMember: User;
  let outsider: User;
  let foreignUser: User;
  let inactiveTarget: User;
  let deletedTarget: User;
  let adminOutsideTarget: User;
  let partialMembershipTarget: User;
  let cpHalfTarget: User;
  let cpInsufficientTarget: User;
  let rttTarget: User;
  let previewTarget: User;
  let overlapTarget: User;
  let noticeTarget: User;
  let malNoticeTarget: User;
  let maxTarget: User;
  let malMaxTarget: User;
  let otherTarget: User;
  let inactiveTypeTarget: User;
  let coverageCpTarget: User;
  let coverageCpColleague: User;
  let coverageMalTarget: User;
  let coverageMalColleague: User;
  let thresholdType: LeaveType;
  let recordOnly: User;
  let recordOnlyTarget: User;
  let deniedApproveTarget: User;
  let cancelTarget: User;
  let cancelPastTarget: User;
  let frozenTarget: User;
  let closedTarget: User;
  let balanceViewer: User;
  let balanceViewTarget: User;
  let balanceHiddenTarget: User;
  let hrAdmin: User;
  let soloManager: User;
  let thresholdTarget: User;

  let managedTeam: Team;
  let ruleEditorTeam: Team;
  let coverageCpTeam: Team;
  let coverageMalTeam: Team;
  let partialTeam: Team;

  let illness: LeaveType;
  let training: LeaveType;
  let paidLeave: LeaveType;
  let rtt: LeaveType;
  let other: LeaveType;
  let inactiveType: LeaveType;

  beforeAll(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(FROZEN_NOW);
    DAY = workingDay(20);
    NEAR_DAY = workingDay(1);
    MAX = twoWorkingDays(20);
    YEAR = Number(DAY.slice(0, 4));
    [organization, foreignOrganization] = await Promise.all([
      db.organization.create({ data: { name: RUN, slug: RUN } }),
      db.organization.create({ data: { name: `${RUN}-foreign`, slug: `${RUN}-foreign` } }),
    ]);
    await Promise.all([
      db.holidayCalendar.create({ data: { organizationId: organization.id, name: `${RUN} calendrier`, holidays: { create: saturdayMarkers(yearsAroundToday()) } } }),
      db.holidayCalendar.create({ data: { organizationId: foreignOrganization.id, name: `${RUN} calendrier étranger`, holidays: { create: saturdayMarkers(yearsAroundToday()) } } }),
    ]);

    const managerRecordRole = await db.aclRole.create({ data: { organizationId: organization.id, name: `${RUN}-record`, permissions: ['request.record.team'] } });
    const adminRecordRole = await db.aclRole.create({ data: { organizationId: organization.id, name: `${RUN}-admin-record`, permissions: ['request.record.team', 'request.approve.any'] } });
    const managerApproveRole = await db.aclRole.create({ data: { organizationId: organization.id, name: `${RUN}-manager-approve`, permissions: ['request.create.self', 'request.edit.self', 'request.approve.team'] } });
    const adminApproveRole = await db.aclRole.create({ data: { organizationId: organization.id, name: `${RUN}-admin-approve`, permissions: ['request.create.self', 'request.edit.self', 'request.approve.any'] } });
    const employeeRole = await db.aclRole.create({ data: { organizationId: organization.id, name: `${RUN}-employee`, permissions: ['request.create.self', 'request.edit.self'] } });
    const deniedRecordRole = await db.aclRole.create({ data: { organizationId: organization.id, name: `${RUN}-denied-record`, permissions: ['request.record.team'] } });
    const deniedApproveRole = await db.aclRole.create({ data: { organizationId: organization.id, name: `${RUN}-denied-approve`, permissions: ['request.create.self', 'request.edit.self', 'request.record.team', 'request.approve.team'] } });

    const person = (key: string, data: PersonData = {}) => db.user.create({ data: { organizationId: organization.id, email: `${RUN}-${key}@test.local`, firstName: key, lastName: 'Test', ...data } });
    const foreignPerson = (key: string, data: PersonData = {}) => db.user.create({ data: { organizationId: foreignOrganization.id, email: `${RUN}-foreign-${key}@test.local`, firstName: key, lastName: 'Test', ...data } });

    manager = await person('manager', { role: 'MANAGER' });
    admin = await person('admin', { role: 'ADMIN' });
    employee = await person('employee', { managerId: manager.id });
    trusted = await person('trusted', { managerId: manager.id, autoApprove: true });
    deniedRecordActor = await person('denied-record');
    deniedApproveActor = await person('denied-approve', { managerId: manager.id });

    await db.userAclRole.createMany({ data: [
      { userId: manager.id, roleId: managerRecordRole.id },
      { userId: manager.id, roleId: managerApproveRole.id },
      { userId: admin.id, roleId: adminRecordRole.id },
      { userId: admin.id, roleId: adminApproveRole.id },
      { userId: employee.id, roleId: employeeRole.id },
      { userId: trusted.id, roleId: employeeRole.id },
      { userId: deniedRecordActor.id, roleId: deniedRecordRole.id },
      { userId: deniedApproveActor.id, roleId: deniedApproveRole.id },
    ] });
    await db.userPermissionOverride.create({ data: { userId: deniedRecordActor.id, permission: 'request.record.team', effect: 'DENY' } });
    await db.userPermissionOverride.create({ data: { userId: deniedApproveActor.id, permission: 'request.approve.team', effect: 'DENY' } });

    [managedTeam, ruleEditorTeam, coverageCpTeam, coverageMalTeam, partialTeam] = await Promise.all([
      db.team.create({ data: { organizationId: organization.id, name: `${RUN} équipe managée`, managerId: manager.id } }),
      db.team.create({ data: { organizationId: organization.id, name: `${RUN} activité suppléée` } }),
      db.team.create({ data: { organizationId: organization.id, name: `${RUN} couverture CP bloquée`, managerId: manager.id, minimumAvailable: 2, coverageMode: 'BLOCK' } }),
      db.team.create({ data: { organizationId: organization.id, name: `${RUN} couverture MAL bloquée`, managerId: manager.id, minimumAvailable: 2, coverageMode: 'BLOCK' } }),
      db.team.create({ data: { organizationId: organization.id, name: `${RUN} équipe partielle`, managerId: manager.id } }),
    ]);
    await db.teamRuleEditor.create({ data: { teamId: ruleEditorTeam.id, userId: manager.id, role: 'DEPUTY' } });

    [
      directReport,
      managedTeamMember,
      ruleEditorTeamMember,
      outsider,
      foreignUser,
      inactiveTarget,
      deletedTarget,
      adminOutsideTarget,
      partialMembershipTarget,
      cpHalfTarget,
      cpInsufficientTarget,
      rttTarget,
      previewTarget,
      overlapTarget,
      noticeTarget,
      malNoticeTarget,
      maxTarget,
      malMaxTarget,
      otherTarget,
      inactiveTypeTarget,
      coverageCpTarget,
      coverageCpColleague,
      coverageMalTarget,
      coverageMalColleague,
    ] = await Promise.all([
      person('direct', { managerId: manager.id }),
      person('managed-team', { primaryTeamId: managedTeam.id }),
      person('rule-editor', { primaryTeamId: ruleEditorTeam.id }),
      person('outsider'),
      foreignPerson('foreign'),
      person('inactive', { managerId: manager.id, status: 'DISABLED' }),
      person('deleted', { managerId: manager.id, deletedAt: new Date() }),
      person('admin-outside'),
      person('partial-membership'),
      person('cp-half', { managerId: manager.id }),
      person('cp-insufficient', { managerId: manager.id }),
      person('rtt', { managerId: manager.id }),
      person('preview', { managerId: manager.id }),
      person('overlap', { managerId: manager.id }),
      person('notice', { managerId: manager.id }),
      person('mal-notice', { managerId: manager.id }),
      person('max', { managerId: manager.id }),
      person('mal-max', { managerId: manager.id }),
      person('other', { managerId: manager.id }),
      person('inactive-type', { managerId: manager.id }),
      person('coverage-cp', { primaryTeamId: coverageCpTeam.id }),
      person('coverage-cp-colleague', { primaryTeamId: coverageCpTeam.id }),
      person('coverage-mal', { primaryTeamId: coverageMalTeam.id }),
      person('coverage-mal-colleague', { primaryTeamId: coverageMalTeam.id }),
    ]);
    await db.teamMembership.create({ data: { teamId: partialTeam.id, userId: partialMembershipTarget.id, startDate: new Date(`${addDays(DAY, 1)}T00:00:00.000Z`) } });

    [illness, training, paidLeave, rtt, other, inactiveType] = await Promise.all([
      db.leaveType.create({ data: { organizationId: organization.id, code: 'MAL', label: 'Maladie', requiresBalance: false, privacyLevel: 'SENSITIVE' } }),
      db.leaveType.create({ data: { organizationId: organization.id, code: 'FORM', label: 'Formation', requiresBalance: false } }),
      db.leaveType.create({ data: { organizationId: organization.id, code: 'CP', label: 'Congés payés', requiresBalance: true } }),
      db.leaveType.create({ data: { organizationId: organization.id, code: 'RTT', label: 'RTT', requiresBalance: true } }),
      db.leaveType.create({ data: { organizationId: organization.id, code: 'OTHER', label: 'Autre absence', requiresBalance: false } }),
      db.leaveType.create({ data: { organizationId: organization.id, code: 'INACTIF', label: 'Type inactif', requiresBalance: false, active: false } }),
    ]);
    await Promise.all([
      db.leavePolicy.create({ data: { leaveTypeId: illness.id, name: 'MAL notice/max', minimumNoticeDays: 5, maximumConsecutiveDays: 1, balanceRequired: false } }),
      db.leavePolicy.create({ data: { leaveTypeId: other.id, name: 'OTHER notice/max', minimumNoticeDays: 5, maximumConsecutiveDays: 1, balanceRequired: false } }),
    ]);

    // Fixtures des décisions 2026-10-21 : droit de pré-validation exigé pour
    // un congé à solde, annulation par un responsable, congés directs.
    const recordOnlyRole = await db.aclRole.create({ data: { organizationId: organization.id, name: `${RUN}-record-only`, permissions: ['request.record.team'] } });
    const balanceViewRole = await db.aclRole.create({ data: { organizationId: organization.id, name: `${RUN}-balance-view`, permissions: ['request.record.team', 'request.approve.team', 'balance.view.team'] } });
    const hrRole = await db.aclRole.create({ data: { organizationId: organization.id, name: `${RUN}-hr`, permissions: ['user.manage', 'request.approve.any'] } });

    recordOnly = await person('record-only');
    balanceViewer = await person('balance-viewer');
    [deniedApproveTarget, cancelTarget, cancelPastTarget, frozenTarget, closedTarget, balanceHiddenTarget, hrAdmin, soloManager, thresholdTarget] = await Promise.all([
      person('denied-approve-target', { managerId: deniedApproveActor.id }),
      person('cancel-target', { managerId: manager.id }),
      person('cancel-past-target', { managerId: manager.id }),
      person('frozen-target', { managerId: manager.id }),
      person('closed-target', { managerId: manager.id }),
      person('balance-hidden-target', { managerId: manager.id }),
      person('hr-admin'),
      person('solo-manager'),
      person('threshold-target', { managerId: manager.id }),
    ]);
    recordOnlyTarget = await person('record-only-target', { managerId: recordOnly.id });
    balanceViewTarget = await person('balance-view-target', { managerId: balanceViewer.id });

    await db.userAclRole.createMany({ data: [
      { userId: recordOnly.id, roleId: recordOnlyRole.id },
      { userId: balanceViewer.id, roleId: balanceViewRole.id },
      { userId: hrAdmin.id, roleId: hrRole.id },
      { userId: soloManager.id, roleId: managerApproveRole.id },
    ] });

    thresholdType = await db.leaveType.create({ data: { organizationId: organization.id, code: 'THRESH', label: 'Congé à seuil', requiresBalance: false } });
    await db.leavePolicy.create({ data: { leaveTypeId: thresholdType.id, name: 'THRESH seuil', extraApprovalThresholdDays: 1, balanceRequired: false } });
  });

  afterAll(async () => {
    vi.useRealTimers();
    const organizationIds = [organization?.id, foreignOrganization?.id].filter((id): id is string => !!id);
    if (organizationIds.length === 0) return;
    const inOrg = { organizationId: { in: organizationIds } };
    await withTestLedgerCleanup((tx) => tx.leaveBalanceTransaction.deleteMany({ where: { account: { user: inOrg } } }));
    await db.balanceAdjustmentRequest.deleteMany({ where: inOrg });
    await db.leaveBalanceAccount.deleteMany({ where: { user: inOrg } });
    await db.closeoutRun.deleteMany({ where: inOrg });
    await db.emailOutbox.deleteMany({ where: inOrg });
    await db.notification.deleteMany({ where: { user: inOrg } });
    await db.auditEvent.deleteMany({ where: inOrg });
    await db.leaveHandover.deleteMany({ where: inOrg });
    await db.leaveRequestEvent.deleteMany({ where: { request: inOrg } });
    await db.approvalStep.deleteMany({ where: { leaveRequest: inOrg } });
    await db.leaveRequest.deleteMany({ where: inOrg });
    await db.leavePolicy.deleteMany({ where: { leaveType: inOrg } });
    await db.leaveType.deleteMany({ where: inOrg });
    await db.teamRuleEditor.deleteMany({ where: { team: inOrg } });
    await db.teamMembership.deleteMany({ where: { team: inOrg } });
    await db.userPermissionOverride.deleteMany({ where: { user: inOrg } });
    await db.userAclRole.deleteMany({ where: { user: inOrg } });
    await db.user.updateMany({ where: inOrg, data: { primaryTeamId: null, managerId: null, workScheduleId: null } });
    await db.team.deleteMany({ where: inOrg });
    await db.user.deleteMany({ where: inOrg });
    await db.aclRole.deleteMany({ where: inOrg });
    await db.holiday.deleteMany({ where: { holidayCalendar: inOrg } });
    await db.holidayCalendar.deleteMany({ where: inOrg });
    await db.organizationFeatureConfig.deleteMany({ where: inOrg });
    await db.teamFeatureConfig.deleteMany({ where: inOrg });
    await db.organization.deleteMany({ where: { id: { in: organizationIds } } });
  });

  it('enregistre une absence FORM pour un rattachement direct, sans étape et avec audit/notification', async () => {
    const result = await recordTeamAbsence(manager, { targetUserId: directReport.id, leaveTypeId: training.id, startDate: DAY, endDate: DAY, startPart: FULL, endPart: FULL });
    expect(result.request).toMatchObject({ organizationId: organization.id, userId: directReport.id, leaveTypeId: training.id, status: 'APPROVED' });
    expect(Number(result.request.chargedQuantity)).toBe(1);
    expect(result.request.submittedAt).toBeTruthy();
    expect(result.request.decidedAt).toBeTruthy();
    expect(await db.approvalStep.count({ where: { leaveRequestId: result.request.id } })).toBe(0);
    expect(await db.leaveRequestEvent.findFirst({ where: { requestId: result.request.id, type: 'recorded_by_manager', actorId: manager.id } })).toBeTruthy();
    expect(await db.auditEvent.findFirst({ where: { organizationId: organization.id, action: 'leave_request.record_team', subjectId: result.request.id } })).toBeTruthy();
    expect(await db.notification.findUnique({ where: { userId_sourceKey: { userId: directReport.id, sourceKey: `team-absence-recorded:${result.request.id}` } } })).toBeTruthy();
  });

  it('autorise le manager d équipe, mais plus le suppléant de règle de continuité', async () => {
    const managed = await recordTeamAbsence(manager, { targetUserId: managedTeamMember.id, leaveTypeId: training.id, startDate: DAY, endDate: DAY, startPart: FULL, endPart: FULL });
    expect(managed.request.status).toBe('APPROVED');
    expect(await db.approvalStep.count({ where: { leaveRequestId: managed.request.id } })).toBe(0);

    // Décision 2026-10-21 : saisir et consulter suivent le même périmètre. Le
    // suppléant d'une règle de continuité ne pré-valide pas et ne pouvait pas
    // relire la fiche créée : il ne peut plus l'enregistrer.
    await expect(recordTeamAbsence(manager, { targetUserId: ruleEditorTeamMember.id, leaveTypeId: training.id, startDate: DAY, endDate: DAY, startPart: FULL, endPart: FULL })).rejects.toMatchObject({ code: 'forbidden', status: 403 });
    expect(await requestCountFor(ruleEditorTeamMember.id)).toBe(0);
  });

  it('autorise un admin avec approve.any hors de son rapport direct', async () => {
    const result = await recordTeamAbsence(admin, { targetUserId: adminOutsideTarget.id, leaveTypeId: training.id, startDate: DAY, endDate: DAY, startPart: FULL, endPart: FULL });
    expect(result.request).toMatchObject({ userId: adminOutsideTarget.id, status: 'APPROVED' });
    expect(await db.approvalStep.count({ where: { leaveRequestId: result.request.id } })).toBe(0);
  });

  it('refuse la saisie pour soi, un DENY de permission, hors périmètre, étranger, inactif, supprimé et rattachement partiel', async () => {
    const base = { leaveTypeId: training.id, startDate: DAY, endDate: DAY, startPart: FULL, endPart: FULL };
    await expect(recordTeamAbsence(manager, { ...base, targetUserId: manager.id })).rejects.toMatchObject({ code: 'forbidden', status: 403 });
    await expect(recordTeamAbsence(deniedRecordActor, { ...base, targetUserId: outsider.id })).rejects.toMatchObject({ code: 'forbidden', status: 403 });
    await expect(recordTeamAbsence(manager, { ...base, targetUserId: outsider.id })).rejects.toMatchObject({ code: 'forbidden', status: 403 });
    await expect(recordTeamAbsence(manager, { ...base, targetUserId: foreignUser.id })).rejects.toMatchObject({ code: 'forbidden', status: 403 });
    await expect(recordTeamAbsence(manager, { ...base, targetUserId: inactiveTarget.id })).rejects.toMatchObject({ code: 'forbidden', status: 403 });
    await expect(recordTeamAbsence(manager, { ...base, targetUserId: deletedTarget.id })).rejects.toMatchObject({ code: 'forbidden', status: 403 });
    await expect(recordTeamAbsence(manager, { ...base, targetUserId: partialMembershipTarget.id })).rejects.toMatchObject({ code: 'forbidden', status: 403 });
    expect(await requestCountFor(outsider.id)).toBe(0);
    expect(await requestCountFor(foreignUser.id)).toBe(0);
    expect(await requestCountFor(inactiveTarget.id)).toBe(0);
    expect(await requestCountFor(deletedTarget.id)).toBe(0);
    expect(await requestCountFor(partialMembershipTarget.id)).toBe(0);
  });

  it('refuse un type inactif avec une erreur métier lisible', async () => {
    await expect(recordTeamAbsence(manager, { targetUserId: inactiveTypeTarget.id, leaveTypeId: inactiveType.id, startDate: DAY, endDate: DAY, startPart: FULL, endPart: FULL })).rejects.toMatchObject({ code: 'invalid_recorded_leave_type', status: 422 });
    expect(await requestCountFor(inactiveTypeTarget.id)).toBe(0);
  });

  it('débite exactement une demi-journée CP sans réservation', async () => {
    await allocate(cpHalfTarget.id, paidLeave.id, YEAR, 10);
    const result = await recordTeamAbsence(manager, { targetUserId: cpHalfTarget.id, leaveTypeId: paidLeave.id, startDate: DAY, endDate: DAY, startPart: MORNING, endPart: MORNING });
    expect(result.request).toMatchObject({ userId: cpHalfTarget.id, leaveTypeId: paidLeave.id, status: 'APPROVED', startPart: MORNING, endPart: MORNING });
    expect(Number(result.request.chargedQuantity)).toBe(0.5);
    expect(await db.approvalStep.count({ where: { leaveRequestId: result.request.id } })).toBe(0);
    expect(await ledgerForRequest(result.request.id)).toEqual([{ type: 'CONSUMPTION', quantity: -0.5 }]);
    const account = await db.leaveBalanceAccount.findFirst({ where: { userId: cpHalfTarget.id, leaveTypeId: paidLeave.id } });
    expect(account).not.toBeNull();
    expect((await summarizeAccount(account!.id)).available).toBeCloseTo(9.5, 2);
  });

  it('débite directement un RTT sans étape', async () => {
    await allocate(rttTarget.id, rtt.id, YEAR, 10);
    const result = await recordTeamAbsence(manager, { targetUserId: rttTarget.id, leaveTypeId: rtt.id, startDate: DAY, endDate: DAY, startPart: FULL, endPart: FULL });
    expect(result.request.status).toBe('APPROVED');
    expect(Number(result.request.chargedQuantity)).toBe(1);
    expect(await db.approvalStep.count({ where: { leaveRequestId: result.request.id } })).toBe(0);
    expect(await ledgerForRequest(result.request.id)).toEqual([{ type: 'CONSUMPTION', quantity: -1 }]);
    const account = await db.leaveBalanceAccount.findFirst({ where: { userId: rttTarget.id, leaveTypeId: rtt.id } });
    expect(account).not.toBeNull();
    expect((await summarizeAccount(account!.id)).available).toBeCloseTo(9, 2);
  });

  it('preview ne crée ni compte, ni demande, ni écriture de grand livre', async () => {
    expect(await db.leaveBalanceAccount.count({ where: { userId: previewTarget.id, leaveTypeId: paidLeave.id } })).toBe(0);
    const preview = await previewTeamAbsence(manager, { targetUserId: previewTarget.id, leaveTypeId: paidLeave.id, startDate: DAY, endDate: DAY, startPart: MORNING, endPart: MORNING });
    expect(preview.chargedDays).toBe(0.5);
    expect(preview.sufficient).toBe(false);
    // Aucun droit alloué : l'aperçu l'annonce comme raison de refus, sans écrire.
    expect(preview.blockers).toHaveLength(1);
    expect(await db.leaveBalanceAccount.count({ where: { userId: previewTarget.id, leaveTypeId: paidLeave.id } })).toBe(0);
    expect(await db.leaveRequest.count({ where: { userId: previewTarget.id } })).toBe(0);
    expect(await db.leaveBalanceTransaction.count({ where: { account: { userId: previewTarget.id } } })).toBe(0);
  });

  it('refuse un solde insuffisant sans créer de consommation', async () => {
    await allocate(cpInsufficientTarget.id, paidLeave.id, YEAR, 0.5);
    await expect(recordTeamAbsence(manager, { targetUserId: cpInsufficientTarget.id, leaveTypeId: paidLeave.id, startDate: DAY, endDate: DAY, startPart: FULL, endPart: FULL })).rejects.toMatchObject({ code: 'insufficient_balance' });
    expect(await requestCountFor(cpInsufficientTarget.id)).toBe(0);
    expect(await db.leaveBalanceTransaction.count({ where: { account: { userId: cpInsufficientTarget.id, leaveTypeId: paidLeave.id }, type: 'CONSUMPTION' } })).toBe(0);
  });

  it('refuse un chevauchement et laisse la première demande seule', async () => {
    const first = await recordTeamAbsence(manager, { targetUserId: overlapTarget.id, leaveTypeId: illness.id, startDate: DAY, endDate: DAY, startPart: FULL, endPart: FULL });
    expect(first.request.status).toBe('APPROVED');
    await expect(recordTeamAbsence(manager, { targetUserId: overlapTarget.id, leaveTypeId: paidLeave.id, startDate: DAY, endDate: DAY, startPart: FULL, endPart: FULL })).rejects.toMatchObject({ code: 'overlap', status: 409 });
    expect(await requestCountFor(overlapTarget.id)).toBe(1);
  });

  it('bloque un CP par couverture mais laisse passer une MAL observée', async () => {
    await expect(recordTeamAbsence(manager, { targetUserId: coverageCpTarget.id, leaveTypeId: paidLeave.id, startDate: DAY, endDate: DAY, startPart: FULL, endPart: FULL })).rejects.toMatchObject({ code: 'coverage_blocked', status: 409 });
    expect(await requestCountFor(coverageCpTarget.id)).toBe(0);

    const result = await recordTeamAbsence(manager, { targetUserId: coverageMalTarget.id, leaveTypeId: illness.id, startDate: DAY, endDate: DAY, startPart: FULL, endPart: FULL });
    expect(result.request.status).toBe('APPROVED');
    // Contrat aligné sur l'aperçu : une absence observée acceptée n'est jamais
    // retournée comme bloquante, tout en conservant l'alerte de continuité.
    expect(result.coverage.blocked).toBe(false);
    expect(result.coverage.alerts.some((alert) => alert.level === 'block')).toBe(true);
    // Le collègue de la même équipe n'est pas touché par la saisie du cible.
    expect(await requestCountFor(coverageCpColleague.id)).toBe(0);
    expect(await requestCountFor(coverageMalColleague.id)).toBe(0);
  });

  it('n oppose jamais la prévenance à un responsable, applique la durée maximale aux types non observés et la bypass pour MAL', async () => {
    // Décision 2026-10-21 : la prévenance est un avertissement pour une saisie
    // faite par un responsable, tracé dans l'audit.
    const notice = await recordTeamAbsence(manager, { targetUserId: noticeTarget.id, leaveTypeId: other.id, startDate: NEAR_DAY, endDate: NEAR_DAY, startPart: FULL, endPart: FULL });
    expect(notice.request.status).toBe('APPROVED');
    expect(notice.warnings.join(' ')).toContain('Saisie tardive');
    const audited = await db.auditEvent.findFirst({ where: { action: 'leave_request.record_team', subjectId: notice.request.id }, select: { data: true } });
    expect((audited?.data as { noticeWaived?: { required: number } } | null)?.noticeWaived?.required).toBe(5);

    const malNotice = await recordTeamAbsence(manager, { targetUserId: malNoticeTarget.id, leaveTypeId: illness.id, startDate: NEAR_DAY, endDate: NEAR_DAY, startPart: FULL, endPart: FULL });
    expect(malNotice.request.status).toBe('APPROVED');

    await expect(recordTeamAbsence(manager, { targetUserId: maxTarget.id, leaveTypeId: other.id, startDate: MAX.start, endDate: MAX.end, startPart: FULL, endPart: FULL })).rejects.toMatchObject({ code: 'too_long' });
    expect(await requestCountFor(maxTarget.id)).toBe(0);

    const malMax = await recordTeamAbsence(manager, { targetUserId: malMaxTarget.id, leaveTypeId: illness.id, startDate: MAX.start, endDate: MAX.end, startPart: FULL, endPart: FULL });
    expect(malMax.request.status).toBe('APPROVED');
  });

  it('enregistre un type actif sans solde (OTHER) après vérification de politique', async () => {
    const result = await recordTeamAbsence(manager, { targetUserId: otherTarget.id, leaveTypeId: other.id, startDate: DAY, endDate: DAY, startPart: FULL, endPart: FULL });
    expect(result.request.status).toBe('APPROVED');
    expect(await db.approvalStep.count({ where: { leaveRequestId: result.request.id } })).toBe(0);
  });

  it('approuve les congés propres d un manager/admin par permission effective, sans étape', async () => {
    const managerDraft = await createRequest(manager, { leaveTypeId: training.id, startDate: DAY, endDate: DAY, startPart: FULL, endPart: FULL });
    const managerApproved = await submitRequest(manager, managerDraft.id);
    expect(managerApproved.status).toBe('APPROVED');
    expect(await db.approvalStep.count({ where: { leaveRequestId: managerApproved.id } })).toBe(0);

    const adminDraft = await createRequest(admin, { leaveTypeId: training.id, startDate: DAY, endDate: DAY, startPart: FULL, endPart: FULL });
    const adminApproved = await submitRequest(admin, adminDraft.id);
    expect(adminApproved.status).toBe('APPROVED');
    expect(await db.approvalStep.count({ where: { leaveRequestId: adminApproved.id } })).toBe(0);
  });

  it('laisse un employé en PENDING et conserve le mode confiance', async () => {
    const employeeDraft = await createRequest(employee, { leaveTypeId: training.id, startDate: DAY, endDate: DAY, startPart: FULL, endPart: FULL });
    const employeePending = await submitRequest(employee, employeeDraft.id);
    expect(employeePending.status).toBe('PENDING');
    expect(await db.approvalStep.count({ where: { leaveRequestId: employeePending.id } })).toBeGreaterThan(0);

    const trustedDraft = await createRequest(trusted, { leaveTypeId: training.id, startDate: DAY, endDate: DAY, startPart: FULL, endPart: FULL });
    const trustedApproved = await submitRequest(trusted, trustedDraft.id);
    expect(trustedApproved.status).toBe('APPROVED');
    expect(await db.approvalStep.count({ where: { leaveRequestId: trustedApproved.id } })).toBe(0);
    const event = await db.leaveRequestEvent.findFirst({ where: { requestId: trustedApproved.id, type: 'approved' }, select: { data: true } });
    expect((event?.data as { autoApprove?: boolean } | null)?.autoApprove).toBe(true);
    expect(await db.notification.findFirst({ where: { userId: manager.id, type: 'auto_approved_alert', sourceKey: { startsWith: `autoalert:${trustedApproved.id}` } } })).toBeTruthy();
  });

  it('retire l exemption propre quand une surcharge DENY supprime la permission d approbation', async () => {
    const draft = await createRequest(deniedApproveActor, { leaveTypeId: training.id, startDate: DAY, endDate: DAY, startPart: FULL, endPart: FULL });
    const pending = await submitRequest(deniedApproveActor, draft.id);
    expect(pending.status).toBe('PENDING');
    expect(await db.approvalStep.count({ where: { leaveRequestId: pending.id } })).toBeGreaterThan(0);
  });

  it('exige un droit de pré-validation pour enregistrer un congé à solde pour autrui', async () => {
    const cp = { targetUserId: recordOnlyTarget.id, leaveTypeId: paidLeave.id, startDate: DAY, endDate: DAY, startPart: FULL, endPart: FULL };
    await expect(recordTeamAbsence(recordOnly, cp)).rejects.toMatchObject({ code: 'approval_right_required', status: 403 });
    expect(await requestCountFor(recordOnlyTarget.id)).toBe(0);
    // request.record.team seul garde le comportement historique : absence sans solde.
    const formula = await recordTeamAbsence(recordOnly, { ...cp, leaveTypeId: training.id });
    expect(formula.request.status).toBe('APPROVED');
  });

  it('retire le droit d enregistrer un congé à solde quand un DENY touche request.approve.team', async () => {
    const cp = { targetUserId: deniedApproveTarget.id, leaveTypeId: paidLeave.id, startDate: DAY, endDate: DAY, startPart: FULL, endPart: FULL };
    await expect(recordTeamAbsence(deniedApproveActor, cp)).rejects.toMatchObject({ code: 'approval_right_required', status: 403 });
    expect(await requestCountFor(deniedApproveTarget.id)).toBe(0);
    const formula = await recordTeamAbsence(deniedApproveActor, { ...cp, leaveTypeId: training.id });
    expect(formula.request.status).toBe('APPROVED');
  });

  it('annule une absence à solde pour un collaborateur, restitue le solde, notifie et trace', async () => {
    await allocate(cancelTarget.id, paidLeave.id, YEAR, 5);
    const recorded = await recordTeamAbsence(manager, { targetUserId: cancelTarget.id, leaveTypeId: paidLeave.id, startDate: DAY, endDate: DAY, startPart: FULL, endPart: FULL });
    expect(await ledgerForRequest(recorded.request.id)).toEqual([{ type: 'CONSUMPTION', quantity: -1 }]);
    expect(await canCancelRecordedAbsence(manager, recorded.request.id)).toBe(true);

    const cancelled = await cancelRecordedAbsence(manager, recorded.request.id, 'Saisie sur la mauvaise personne.', recorded.request.version);
    expect(cancelled.status).toBe('CANCELLED');
    const ledger = await ledgerForRequest(recorded.request.id);
    expect(ledger.filter((row) => row.type === 'RESTITUTION')).toEqual([{ type: 'RESTITUTION', quantity: 1 }]);
    const account = await db.leaveBalanceAccount.findFirstOrThrow({ where: { userId: cancelTarget.id, leaveTypeId: paidLeave.id } });
    expect((await summarizeAccount(account.id)).available).toBeCloseTo(5, 2);

    const notification = await db.notification.findUnique({
      where: { userId_sourceKey: { userId: cancelTarget.id, sourceKey: `team-absence-cancelled:${recorded.request.id}:v${recorded.request.version}` } },
    });
    expect(notification?.body).toContain('Saisie sur la mauvaise personne.');
    expect(await db.auditEvent.findFirst({ where: { action: 'leave_request.cancel_by_manager', subjectId: recorded.request.id } })).toBeTruthy();
    expect(await canCancelRecordedAbsence(manager, recorded.request.id)).toBe(false);

    // Rejeu : une seconde annulation est refusée, sans double restitution.
    await expect(cancelRecordedAbsence(manager, recorded.request.id, 'Encore.', cancelled.version)).rejects.toMatchObject({ code: 'not_cancellable' });
    expect((await ledgerForRequest(recorded.request.id)).filter((row) => row.type === 'RESTITUTION')).toHaveLength(1);
  });

  it('annule une saisie rétroactive déjà commencée (régularisation)', async () => {
    const past = workingDay(-4);
    await allocate(cancelPastTarget.id, paidLeave.id, Number(past.slice(0, 4)), 5);
    const recorded = await recordTeamAbsence(manager, { targetUserId: cancelPastTarget.id, leaveTypeId: paidLeave.id, startDate: past, endDate: past, startPart: FULL, endPart: FULL });
    expect(recorded.request.status).toBe('APPROVED');
    const cancelled = await cancelRecordedAbsence(manager, recorded.request.id, 'Régularisation après coup.', recorded.request.version);
    expect(cancelled.status).toBe('CANCELLED');
    expect(await ledgerForRequest(recorded.request.id)).toContainEqual({ type: 'RESTITUTION', quantity: 1 });
  });

  it('un administrateur seul raccourcit puis annule directement ses propres congés, avec restitution exacte', async () => {
    await allocate(admin.id, paidLeave.id, YEAR, 10);
    const first = twoWorkingDays(30);
    const draft = await createRequest(admin, { leaveTypeId: paidLeave.id, startDate: first.start, endDate: first.end, startPart: FULL, endPart: FULL });
    const approved = await submitRequest(admin, draft.id);
    expect(approved.status).toBe('APPROVED');

    const shortened = await requestShortening(admin, approved.id, { newEndDate: first.start, newEndPart: FULL });
    expect(shortened.status).toBe('APPROVED');
    expect(Number(shortened.chargedQuantity)).toBe(1);
    expect(await db.auditEvent.findFirst({ where: { action: 'leave_request.shorten_direct', subjectId: approved.id } })).toBeTruthy();

    const second = twoWorkingDays(50);
    const draft2 = await createRequest(admin, { leaveTypeId: paidLeave.id, startDate: second.start, endDate: second.start, startPart: FULL, endPart: FULL });
    const approved2 = await submitRequest(admin, draft2.id);
    const cancelled = await requestCancellation(admin, approved2.id);
    expect(cancelled.status).toBe('CANCELLED');
    expect(await db.auditEvent.findFirst({ where: { action: 'leave_request.cancel_direct', subjectId: approved2.id } })).toBeTruthy();

    const account = await db.leaveBalanceAccount.findFirstOrThrow({ where: { userId: admin.id, leaveTypeId: paidLeave.id } });
    // 10 alloués − 2 posés, − 1 après raccourcissement direct : le second congé
    // (annulé) est entièrement remboursé.
    expect((await summarizeAccount(account.id)).available).toBeCloseTo(9, 2);
  });

  it('informe les administrateurs quand un responsable sans N+1 enregistre directement son congé', async () => {
    const draft = await createRequest(soloManager, { leaveTypeId: training.id, startDate: DAY, endDate: DAY, startPart: FULL, endPart: FULL });
    const approved = await submitRequest(soloManager, draft.id);
    expect(approved.status).toBe('APPROVED');

    const notification = await db.notification.findFirst({
      where: { userId: hrAdmin.id, type: 'auto_approved_alert', sourceKey: { startsWith: `autoalert:${approved.id}` } },
    });
    expect(notification).toBeTruthy();
    // Rejeu idempotent : une seule notification par destinataire et par clé.
    expect(await db.notification.count({ where: { userId: hrAdmin.id, sourceKey: `autoalert:${approved.id}:v${approved.version}` } })).toBe(1);
    expect(await db.notification.count({ where: { userId: soloManager.id, sourceKey: { startsWith: `autoalert:${approved.id}` } } })).toBe(0);
  });

  it('annonce dès l aperçu un compte gelé et refuse l enregistrement', async () => {
    await allocate(frozenTarget.id, paidLeave.id, YEAR, 5);
    const account = await db.leaveBalanceAccount.findFirstOrThrow({ where: { userId: frozenTarget.id, leaveTypeId: paidLeave.id } });
    await db.leaveBalanceAccount.update({ where: { id: account.id }, data: { frozen: true } });
    const input = { targetUserId: frozenTarget.id, leaveTypeId: paidLeave.id, startDate: DAY, endDate: DAY, startPart: FULL, endPart: FULL };
    const preview = await previewTeamAbsence(manager, input);
    expect(preview.sufficient).toBe(false);
    expect(preview.blockers.join(' ')).toContain('gelé');
    await expect(recordTeamAbsence(manager, input)).rejects.toMatchObject({ code: 'balance_frozen' });
  });

  it('ne montre le solde d autrui qu avec balance.view.team', async () => {
    await allocate(balanceHiddenTarget.id, paidLeave.id, YEAR, 5);
    await allocate(balanceViewTarget.id, paidLeave.id, YEAR, 5);
    const hidden = await previewTeamAbsence(manager, { targetUserId: balanceHiddenTarget.id, leaveTypeId: paidLeave.id, startDate: DAY, endDate: DAY, startPart: FULL, endPart: FULL });
    expect(hidden.balance).toBeNull();
    expect(hidden.sufficient).toBe(true);

    const shown = await previewTeamAbsence(balanceViewer, { targetUserId: balanceViewTarget.id, leaveTypeId: paidLeave.id, startDate: DAY, endDate: DAY, startPart: FULL, endPart: FULL });
    expect(shown.balance).toEqual({ available: 5, projected: 4 });
  });

  it('exige request.approve.any au-delà du seuil de pré-validation supplémentaire', async () => {
    const input = { targetUserId: thresholdTarget.id, leaveTypeId: thresholdType.id, startDate: MAX.start, endDate: MAX.end, startPart: FULL, endPart: FULL };
    await expect(recordTeamAbsence(manager, input)).rejects.toMatchObject({ code: 'extra_approval_required', status: 403 });
    expect(await requestCountFor(thresholdTarget.id)).toBe(0);
    const adminResult = await recordTeamAbsence(admin, input);
    expect(adminResult.request.status).toBe('APPROVED');
    expect(adminResult.warnings.join(' ')).toContain('pré-validation supplémentaire');
  });

  it('annonce un exercice clos dès l aperçu', async () => {
    const closedYear = YEAR - 1;
    await allocate(closedTarget.id, paidLeave.id, closedYear, 5);
    await allocate(closedTarget.id, paidLeave.id, YEAR, 5);
    await db.closeoutRun.create({ data: { organizationId: organization.id, year: closedYear, status: 'COMPLETED' } });
    let past = `${closedYear}-11-15`;
    while (isoWeekday(past) > 5) past = addDays(past, 1);
    const preview = await previewTeamAbsence(manager, { targetUserId: closedTarget.id, leaveTypeId: paidLeave.id, startDate: past, endDate: past, startPart: FULL, endPart: FULL });
    expect(preview.warnings.join(' ')).toContain('clos');
  });

  it('ouvre a un porteur de request.record.team les seules absences saisies pour autrui', async () => {
    // Constat D2 : le droit de saisie ne transforme pas toute la file de
    // pré-validation en lecture ouverte au responsable.
    const later = twoWorkingDays(60);
    const draft = await createRequest(employee, { leaveTypeId: training.id, startDate: later.start, endDate: later.start, startPart: FULL, endPart: FULL });
    const pending = await submitRequest(employee, draft.id);
    expect(await canViewRequest(admin, pending)).toBe(false);
    const recorded = await recordTeamAbsence(admin, { targetUserId: employee.id, leaveTypeId: illness.id, startDate: later.end, endDate: later.end, startPart: FULL, endPart: FULL });
    expect(await canViewRequest(admin, recorded.request)).toBe(true);
  });

  it('refuse l annulation par un responsable quand la demande a change depuis l affichage', async () => {
    const dates = twoWorkingDays(40);
    const recorded = await recordTeamAbsence(manager, { targetUserId: cancelTarget.id, leaveTypeId: training.id, startDate: dates.start, endDate: dates.end, startPart: FULL, endPart: FULL });
    const displayed = recorded.request.version;
    // Concurrence : un autre acteur a fait évoluer la demande entre l'affichage
    // de la fiche et le clic « Oui, annuler l'absence ».
    await db.leaveRequest.update({ where: { id: recorded.request.id }, data: { version: { increment: 1 } } });
    await expect(cancelRecordedAbsence(manager, recorded.request.id, 'Encore.', displayed)).rejects.toMatchObject({ code: 'stale_version', status: 409 });
    expect(await db.leaveRequest.findUniqueOrThrow({ where: { id: recorded.request.id }, select: { status: true } })).toEqual({ status: 'APPROVED' });
    expect(await ledgerForRequest(recorded.request.id)).toEqual([]);
  });

  it('au-dela du seuil, le conge propre d un responsable sans request.approve.any suit le circuit', async () => {
    const own = twoWorkingDays(70);
    const draft = await createRequest(manager, { leaveTypeId: thresholdType.id, startDate: own.start, endDate: own.end, startPart: FULL, endPart: FULL });
    const pending = await submitRequest(manager, draft.id);
    expect(pending.status).toBe('PENDING');
    const steps = await db.approvalStep.findMany({ where: { leaveRequestId: pending.id, status: 'PENDING' }, orderBy: { sequence: 'asc' } });
    expect(steps.length).toBeGreaterThanOrEqual(2);
    expect(steps.some((step) => step.approverUserId === manager.id)).toBe(false);
    const preview = await simulateRequest(manager, { leaveTypeId: thresholdType.id, startDate: own.start, endDate: own.end, startPart: FULL, endPart: FULL }, pending.id);
    expect(preview.extraApprovalCircuit).toBe(true);
    expect(preview.policyNotices.join(' ')).toContain('circuit de validation');

    // Avec request.approve.any, l enregistrement direct reste possible.
    const adminDraft = await createRequest(admin, { leaveTypeId: thresholdType.id, startDate: own.start, endDate: own.end, startPart: FULL, endPart: FULL });
    const approved = await submitRequest(admin, adminDraft.id);
    expect(approved.status).toBe('APPROVED');
    const adminPreview = await simulateRequest(admin, { leaveTypeId: thresholdType.id, startDate: own.start, endDate: own.end, startPart: FULL, endPart: FULL }, approved.id);
    expect(adminPreview.extraApprovalCircuit).toBe(false);
    expect(adminPreview.policyNotices.join(' ')).toContain('reste enregistré directement');
  });

  it('apercu et enregistrement routent un exercice clos de la meme facon', async () => {
    // Constat D5 (vérifié puis réfuté) : l'aperçu ne peut pas dépenser le
    // résiduel d'un compte clos — postTransaction refuse tout débit d'un
    // exercice clos au-delà de ce que la transaction y a crédité. Aperçu et
    // enregistrement doivent donc tomber d'accord, dans les deux sens.
    const closedYear = YEAR - 2;
    const calendar = await db.holidayCalendar.findFirstOrThrow({ where: { organizationId: organization.id } });
    await db.holiday.createMany({ data: saturdayMarkers([closedYear]).map((marker) => ({ ...marker, holidayCalendarId: calendar.id })) });
    const residual = await db.user.create({ data: { organizationId: organization.id, email: `${RUN}-clos-residuel-${Date.now()}@test.local`, firstName: 'Clos', lastName: 'Résiduel', managerId: manager.id } });
    await allocate(residual.id, paidLeave.id, closedYear, 5);
    await allocate(residual.id, paidLeave.id, YEAR, 1);
    await allocate(residual.id, rtt.id, closedYear, 5);
    for (const year of [closedYear]) {
      await db.closeoutRun.upsert({ where: { organizationId_year: { organizationId: organization.id, year } }, create: { organizationId: organization.id, year, status: 'COMPLETED' }, update: {} });
    }
    let past = `${closedYear}-11-15`;
    while (isoWeekday(past) > 5) past = addDays(past, 1);
    let other = addDays(past, 7);
    while (isoWeekday(other) > 5) other = addDays(other, 1);

    const input = { targetUserId: residual.id, leaveTypeId: paidLeave.id, startDate: past, endDate: past, startPart: FULL, endPart: FULL };
    const preview = await previewTeamAbsence(manager, input);
    expect(preview.warnings.join(' ')).toContain('clos');
    expect(preview.sufficient).toBe(true);
    const recorded = await recordTeamAbsence(manager, input);
    expect(recorded.request.status).toBe('APPROVED');
    const rows = await db.leaveBalanceTransaction.findMany({ where: { requestId: recorded.request.id }, select: { quantity: true, account: { select: { periodStart: true } } } });
    expect(rows).toHaveLength(1);
    expect(Number(rows[0].quantity)).toBe(-1);
    expect(rows[0].account.periodStart.slice(0, 4)).toBe(String(YEAR));

    // L'exercice ouvert ne couvre pas : l'aperçu refuse, l'enregistrement
    // refuse aussi — le résiduel de 5 jours du compte clos n'est jamais dépensé.
    const rttInput = { ...input, leaveTypeId: rtt.id, startDate: other, endDate: other };
    const rttPreview = await previewTeamAbsence(manager, rttInput);
    expect(rttPreview.sufficient).toBe(false);
    expect(rttPreview.blockers.join(' ')).toContain('ne couvre pas');
    await expect(recordTeamAbsence(manager, rttInput)).rejects.toMatchObject({ code: 'insufficient_balance' });
  });
});
