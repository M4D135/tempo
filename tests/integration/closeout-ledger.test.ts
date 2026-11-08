import { withTestLedgerCleanup } from '../helpers/test-db-cleanup';
// Clôture annuelle et règlement des exercices clos, sur une vraie base :
// scénarios chiffrés de l'annexe A de la reprise d'audit, test d'équivalence
// et gardes du grand livre. Organisation dédiée : closeYear est global.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { User } from '@/generated/prisma/client';
import { db } from '@/server/db';
import { closeYear, previewCloseout } from '@/server/services/closeout';
import { createRequest, decideRequest, submitRequest } from '@/server/services/leave-requests';
import { ensureAccount, postTransaction } from '@/server/services/balances';
import { withSerializable } from '@/server/services/transactions';
import { saturdayMarkers } from '../helpers/holiday-years';
import { GET as provisionExport } from '@/app/api/v1/exports/provision/route';
import { readSemicolonCsv } from '../helpers/csv';
import { allocateBulkAction, previewBulkAllocateAction } from '@/app/(app)/admin/actions';

const auth = vi.hoisted(() => ({ requireUser: vi.fn() }));
vi.mock('@/server/auth', () => ({ requireUser: auth.requireUser, SESSION_COOKIE: 'test', AuthError: class extends Error {
  constructor(public status: number, message: string) { super(message); }
} }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

const RUN = `closeout-ledger-${Date.now()}`;
const hasDb = !!process.env.DATABASE_URL;
// Préparation au 15/12/2026, clôture et décisions tardives au 10/01/2027.
const DECEMBER = new Date('2026-12-15T10:00:00Z');
const JANUARY = new Date('2027-01-10T10:00:00Z');

type Entry = [string, number];
type TypeKey = 'none' | 'cap5' | 'none4b' | 'neg' | 'cap0' | 'late' | 'cap5late';
const sorted = (entries: Entry[]) => [...entries].sort((a, b) => a[0].localeCompare(b[0]) || a[1] - b[1]);

describe.skipIf(!hasDb)('clôture annuelle et règlement des exercices clos (annexe A)', () => {
  let organizationId = '';
  let employeeRoleId = '';
  let admin: User;
  let manager: User;
  const types = {} as Record<TypeKey, string>;
  const people: Record<string, User> = {};
  const requests: Record<string, string> = {};
  let preview: Awaited<ReturnType<typeof previewCloseout>>;

  async function ledger(key: string, type: TypeKey, year: number) {
    const account = await db.leaveBalanceAccount.findUnique({ where: { userId_leaveTypeId_periodStart: { userId: people[key].id, leaveTypeId: types[type], periodStart: `${year}-01-01` } } });
    if (!account) return { exists: false, locked: false, frozen: false, sum: 0, entries: [] as Entry[] };
    const rows = await db.leaveBalanceTransaction.findMany({ where: { accountId: account.id }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
    const entries = rows.map((row): Entry => [row.type, Number(row.quantity)]);
    return { exists: true, locked: account.locked, frozen: account.frozen, sum: entries.reduce((sum, [, quantity]) => sum + quantity, 0), entries };
  }
  async function expectLedger(key: string, type: TypeKey, year: number, expected: Entry[]) {
    const actual = await ledger(key, type, year);
    expect(sorted(actual.entries)).toEqual(sorted(expected));
    return actual;
  }
  const sumOf = async (key: string, type: TypeKey, year: number) => (await ledger(key, type, year)).sum;

  async function leaveType(key: TypeKey, policy: { carryoverLimit?: number | null; allowNegative?: boolean; negativeLimit?: number; minimumNoticeDays?: number }) {
    const type = await db.leaveType.create({ data: { organizationId, code: `T-${key}`.slice(0, 20), label: `Congés ${key}`, requiresBalance: true } });
    await db.leavePolicy.create({ data: { leaveTypeId: type.id, name: `Politique ${key}`, carryoverLimit: policy.carryoverLimit ?? null,
      allowNegative: policy.allowNegative ?? false, negativeLimit: policy.negativeLimit ?? 0, minimumNoticeDays: policy.minimumNoticeDays ?? 0 } });
    types[key] = type.id;
  }
  async function person(key: string) {
    const user = await db.user.create({ data: { organizationId, email: `${RUN}-${key}@test.local`, firstName: 'Scénario', lastName: key, managerId: manager.id } });
    await db.userAclRole.create({ data: { userId: user.id, roleId: employeeRoleId } });
    people[key] = user;
    return user;
  }
  async function credit(key: string, type: TypeKey, year: number, quantity: number, kind: 'ALLOCATION' | 'ADJUSTMENT' | 'CONSUMPTION' = 'ALLOCATION') {
    await withSerializable(async (tx) => {
      const account = await ensureAccount(tx, people[key].id, types[type], year);
      await postTransaction(tx, { accountId: account.id, type: kind, quantity, effectiveDate: `${year}-06-01`, reason: 'Préparation du scénario' });
    });
  }
  async function submit(key: string, type: TypeKey, startDate: string, endDate: string) {
    const created = await createRequest(people[key], { leaveTypeId: types[type], startDate, endDate, startPart: 'FULL', endPart: 'FULL' });
    await submitRequest(people[key], created.id);
    requests[key] = created.id;
  }
  async function decide(key: string, action: 'approve' | 'reject' | 'request_changes') {
    const request = await db.leaveRequest.findUniqueOrThrow({ where: { id: requests[key] } });
    await decideRequest(manager, request.id, request.version, action, action === 'approve' ? undefined : 'Décision du scénario');
  }
  /** Rythme lundi→vendredi, sauf les demi-journées données. */
  async function schedule(key: string, name: string, overrides: Record<number, { morningWorking: boolean; afternoonWorking: boolean }>) {
    const created = await db.workSchedule.create({ data: { organizationId, name: `${name}-${key}`, days: { create: [1, 2, 3, 4, 5, 6, 7].map((weekday) => {
      const half = overrides[weekday] ?? { morningWorking: weekday <= 5, afternoonWorking: weekday <= 5 };
      return { weekday, working: half.morningWorking || half.afternoonWorking, ...half };
    }) } } });
    await db.user.update({ where: { id: people[key].id }, data: { workScheduleId: created.id } });
  }

  beforeAll(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(DECEMBER);
    organizationId = (await db.organization.create({ data: { name: RUN, slug: RUN } })).id;
    await db.holidayCalendar.create({ data: { organizationId, name: 'Calendrier sans férié', holidays: { create: saturdayMarkers([2025, 2026, 2027]) } } });
    const [adminRole, managerRole, employeeRole] = await Promise.all([
      db.aclRole.create({ data: { organizationId, name: 'Administration', permissions: ['balance.adjust', 'balance.allocate', 'export.all'] } }),
      db.aclRole.create({ data: { organizationId, name: 'Responsable', permissions: ['request.approve.any', 'request.view.all'] } }),
      db.aclRole.create({ data: { organizationId, name: 'Personne', permissions: ['request.create.self', 'request.edit.self', 'request.cancel.self'] } }),
    ]);
    employeeRoleId = employeeRole.id;
    admin = await db.user.create({ data: { organizationId, email: `${RUN}-admin@test.local`, firstName: 'Admin', lastName: 'Clôture' } });
    manager = await db.user.create({ data: { organizationId, email: `${RUN}-manager@test.local`, firstName: 'Responsable', lastName: 'Équipe' } });
    await db.userAclRole.createMany({ data: [{ userId: admin.id, roleId: adminRole.id }, { userId: manager.id, roleId: managerRole.id }] });

    await leaveType('none', {});
    await leaveType('cap5', { carryoverLimit: 5 });
    await leaveType('none4b', {});
    await leaveType('neg', { allowNegative: true, negativeLimit: 5 });
    await leaveType('cap0', { carryoverLimit: 0, allowNegative: true, negativeLimit: 5 });
    // Saisie a posteriori : la prévenance négative permet de soumettre une
    // absence passée, seul moyen de dérouler 3e, 5, 5b et 7 à la lettre.
    await leaveType('late', { minimumNoticeDays: -400 });
    await leaveType('cap5late', { carryoverLimit: 5, minimumNoticeDays: -400 });

    // ── Décembre 2026 : tout ce qui précède la clôture ─────────────────────
    for (const [key, type] of [['s1', 'none'], ['s2', 'cap5']] as const) { await person(key); await credit(key, type, 2026, 10); }
    for (const [key, type] of [['s3', 'cap5'], ['s3a', 'cap5'], ['s3b', 'cap5'], ['s3c', 'cap5'], ['s3e', 'cap5late'], ['s4', 'none'], ['s4b', 'none4b'], ['s10', 'none'],
      ['eqA', 'cap5'], ['eqB', 'cap5'], ['eqC', 'cap5'], ['eqD', 'cap5']] as const) {
      await person(key); await credit(key, type, 2026, 10); await submit(key, type, '2026-12-28', '2026-12-30');
    }
    // 3d : jeudi chômé à la soumission (lundi→jeudi = 3 j), matin du jeudi travaillé à l'approbation (3,5 j).
    await person('s3d'); await credit('s3d', 'cap5', 2026, 10);
    await schedule('s3d', 'sans-jeudi', { 4: { morningWorking: false, afternoonWorking: false } });
    await submit('s3d', 'cap5', '2026-12-28', '2026-12-31');
    // 5 : 10 j sur 2026, absence saisie en janvier. 5b : aucun compte 2026, 10 j sur 2027.
    await person('s5'); await credit('s5', 'late', 2026, 10);
    await person('s5b'); await credit('s5b', 'late', 2027, 10);
    // 6 : découvert de 1 j. 6b : plafond 0, 10 j pris, 1 j en attente.
    await person('s6'); await credit('s6', 'neg', 2026, 10); await credit('s6', 'neg', 2026, -11, 'ADJUSTMENT');
    await person('s6b'); await credit('s6b', 'cap0', 2026, 10); await credit('s6b', 'cap0', 2026, -10, 'CONSUMPTION');
    await submit('s6b', 'cap0', '2026-12-28', '2026-12-28');
    // 7 : 2 j en attente sur 2025, clôturé avant 2026.
    await person('s7'); await credit('s7', 'late', 2025, 10); await submit('s7', 'late', '2025-12-29', '2025-12-30');
    // 9 : compte 2026 verrouillé par l'ancien modèle, somme 8 dont réservation 2, 8 déjà crédités sur 2027.
    await person('s9'); await credit('s9', 'none', 2026, 10); await submit('s9', 'none', '2026-12-28', '2026-12-29');
    const old2026 = await db.leaveBalanceAccount.findUniqueOrThrow({ where: { userId_leaveTypeId_periodStart: { userId: people.s9.id, leaveTypeId: types.none, periodStart: '2026-01-01' } } });
    await db.leaveBalanceAccount.update({ where: { id: old2026.id }, data: { locked: true, lockedAt: new Date() } });
    const old2027 = await db.leaveBalanceAccount.create({ data: { userId: people.s9.id, leaveTypeId: types.none, periodStart: '2027-01-01', periodEnd: '2027-12-31' } });
    await db.leaveBalanceTransaction.create({ data: { accountId: old2027.id, type: 'CARRYOVER', quantity: 8, effectiveDate: '2027-01-01', reason: 'Report 2026 → 2027' } });
    // 10 : personne partie, comptes 2026 et 2027 gelés avant la clôture.
    await withSerializable((tx) => ensureAccount(tx, people.s10.id, types.none, 2027));
    await db.leaveBalanceAccount.updateMany({ where: { userId: people.s10.id }, data: { frozen: true, frozenAt: new Date() } });
    // Équivalence : A et C décidés avant la clôture, B et D après.
    await decide('eqA', 'reject');
    await decide('eqC', 'approve');
    preview = await previewCloseout(organizationId, 2026);

    // ── Janvier 2027 : clôtures ─────────────────────────────────────────────
    vi.setSystemTime(JANUARY);
    await closeYear(organizationId, 2025, admin.id);
    await closeYear(organizationId, 2026, admin.id);
  }, 120_000);

  afterAll(async () => {
    vi.useRealTimers();
    if (!organizationId) return;
    const inOrg = { organizationId };
    await withTestLedgerCleanup((tx) => tx.leaveBalanceTransaction.deleteMany({ where: { account: { user: inOrg } } }));
    await db.leaveBalanceAccount.deleteMany({ where: { user: inOrg } });
    await db.closeoutRun.deleteMany({ where: inOrg });
    await db.emailOutbox.deleteMany({ where: inOrg });
    await db.notification.deleteMany({ where: { user: inOrg } });
    await db.auditEvent.deleteMany({ where: inOrg });
    await db.leaveRequestEvent.deleteMany({ where: { request: inOrg } });
    await db.approvalStep.deleteMany({ where: { leaveRequest: inOrg } });
    await db.leaveRequest.deleteMany({ where: inOrg });
    await db.leavePolicy.deleteMany({ where: { leaveType: inOrg } });
    await db.leaveType.deleteMany({ where: inOrg });
    await db.userAclRole.deleteMany({ where: { user: inOrg } });
    await db.user.deleteMany({ where: inOrg });
    await db.workSchedule.deleteMany({ where: inOrg });
    await db.aclRole.deleteMany({ where: inOrg });
    await db.holidayCalendar.deleteMany({ where: inOrg });
    await db.organization.delete({ where: { id: organizationId } });
  });

  it('aperçu de décembre : découvert et demandes en attente, sans écriture', () => {
    expect(preview.items).toContainEqual(expect.objectContaining({ userId: people.s6.id, debt: 1, carryover: 0, expired: 0 }));
    expect(preview.items).toContainEqual(expect.objectContaining({ userId: people.s3.id, available: 7, carryover: 5, expired: 2 }));
    expect(preview.pendingRequests.map((row) => row.id)).toEqual(expect.arrayContaining([requests.s3, requests.s6b, requests.s10]));
  });

  it('1 — sans plafond : tout est reporté, 2026 à zéro et verrouillé', async () => {
    const closed = await expectLedger('s1', 'none', 2026, [['ALLOCATION', 10], ['CARRYOVER_OUT', -10]]);
    expect(closed).toMatchObject({ sum: 0, locked: true });
    await expectLedger('s1', 'none', 2027, [['CARRYOVER', 10]]);
  });

  it('2 — plafond 5 : 5 expirent, 5 sont reportés', async () => {
    await expectLedger('s2', 'cap5', 2026, [['ALLOCATION', 10], ['EXPIRATION', -5], ['CARRYOVER_OUT', -5]]);
    expect(await sumOf('s2', 'cap5', 2027)).toBe(5);
  });

  it('3 — 3 j en attente au 31/12, plafond 5 : la somme de 7 est soldée', async () => {
    await expectLedger('s3', 'cap5', 2026, [['ALLOCATION', 10], ['RESERVATION', -3], ['EXPIRATION', -2], ['CARRYOVER_OUT', -5]]);
    expect(await sumOf('s3', 'cap5', 2027)).toBe(5);
  });

  it('3a — approuvée en janvier, même durée : la consommation reprend la réservation', async () => {
    await decide('s3a', 'approve');
    await expectLedger('s3a', 'cap5', 2026, [['ALLOCATION', 10], ['RESERVATION', -3], ['EXPIRATION', -2], ['CARRYOVER_OUT', -5], ['RESERVATION_RELEASE', 3], ['CONSUMPTION', -3]]);
    expect(await sumOf('s3a', 'cap5', 2026)).toBe(0);
    expect(await sumOf('s3a', 'cap5', 2027)).toBe(5);
  });

  it('3b — refusée en janvier : le plafond est atteint, la libération expire', async () => {
    await decide('s3b', 'reject');
    await expectLedger('s3b', 'cap5', 2026, [['ALLOCATION', 10], ['RESERVATION', -3], ['EXPIRATION', -2], ['CARRYOVER_OUT', -5], ['RESERVATION_RELEASE', 3], ['EXPIRATION', -3]]);
    expect(await sumOf('s3b', 'cap5', 2027)).toBe(5);
  });

  it('3c — approuvée avec une durée recalculée à 2,5 : la demi-journée rendue expire', async () => {
    await schedule('s3c', 'mercredi-matin', { 3: { morningWorking: true, afternoonWorking: false } });
    await decide('s3c', 'approve');
    await expectLedger('s3c', 'cap5', 2026, [['ALLOCATION', 10], ['RESERVATION', -3], ['EXPIRATION', -2], ['CARRYOVER_OUT', -5], ['RESERVATION_RELEASE', 3], ['CONSUMPTION', -2.5], ['EXPIRATION', -0.5]]);
    expect(await sumOf('s3c', 'cap5', 2027)).toBe(5);
  });

  it('3d — approuvée avec une durée recalculée à 3,5 : le surplus se paie sur 2027', async () => {
    await schedule('s3d', 'jeudi-matin', { 4: { morningWorking: true, afternoonWorking: false } });
    await decide('s3d', 'approve');
    await expectLedger('s3d', 'cap5', 2026, [['ALLOCATION', 10], ['RESERVATION', -3], ['EXPIRATION', -2], ['CARRYOVER_OUT', -5], ['RESERVATION_RELEASE', 3], ['CONSUMPTION', -3]]);
    await expectLedger('s3d', 'cap5', 2027, [['CARRYOVER', 5], ['CONSUMPTION', -0.5]]);
  });

  it('3e — renvoyée pour modification puis resoumise et approuvée : la libération expire, la reprise se paie sur 2027', async () => {
    await decide('s3e', 'request_changes');
    await expectLedger('s3e', 'cap5late', 2026, [['ALLOCATION', 10], ['RESERVATION', -3], ['EXPIRATION', -2], ['CARRYOVER_OUT', -5], ['RESERVATION_RELEASE', 3], ['EXPIRATION', -3]]);
    await submitRequest(people.s3e, requests.s3e);
    await decide('s3e', 'approve');
    expect((await ledger('s3e', 'cap5late', 2026)).sum).toBe(0);
    await expectLedger('s3e', 'cap5late', 2027, [['CARRYOVER', 5], ['RESERVATION', -3], ['RESERVATION_RELEASE', 3], ['CONSUMPTION', -3]]);
  });

  it('4 — sans plafond, refusée en janvier : la libération est reportée', async () => {
    expect(await sumOf('s4', 'none', 2027)).toBe(7);
    await decide('s4', 'reject');
    await expectLedger('s4', 'none', 2026, [['ALLOCATION', 10], ['RESERVATION', -3], ['CARRYOVER_OUT', -7], ['RESERVATION_RELEASE', 3], ['CARRYOVER_OUT', -3]]);
    expect(await sumOf('s4', 'none', 2027)).toBe(10);
  });

  it('4b — un plafond saisi après la clôture ne s’applique pas au règlement', async () => {
    await db.leavePolicy.updateMany({ where: { leaveTypeId: types.none4b }, data: { carryoverLimit: 5 } });
    expect(await sumOf('s4b', 'none4b', 2027)).toBe(7);
    await decide('s4b', 'reject');
    await expectLedger('s4b', 'none4b', 2026, [['ALLOCATION', 10], ['RESERVATION', -3], ['CARRYOVER_OUT', -7], ['RESERVATION_RELEASE', 3], ['CARRYOVER_OUT', -3]]);
    expect(await sumOf('s4b', 'none4b', 2027)).toBe(10);
  });

  it('5 — absence de décembre saisie et approuvée en janvier : rien sur 2026, débit sur 2027', async () => {
    await submit('s5', 'late', '2026-12-28', '2026-12-30');
    await decide('s5', 'approve');
    await expectLedger('s5', 'late', 2026, [['ALLOCATION', 10], ['CARRYOVER_OUT', -10]]);
    expect(await sumOf('s5', 'late', 2027)).toBe(7);
  });

  it('5b — sans compte 2026 : aucun compte ouvert n’est créé sur l’année close', async () => {
    await submit('s5b', 'late', '2026-12-28', '2026-12-30');
    await decide('s5b', 'approve');
    expect((await ledger('s5b', 'late', 2026)).exists).toBe(false);
    expect(await sumOf('s5b', 'late', 2027)).toBe(7);
  });

  it('6 — découvert au 31/12 : la dette passe sur 2027', async () => {
    const closed = await expectLedger('s6', 'neg', 2026, [['ALLOCATION', 10], ['ADJUSTMENT', -11], ['ADJUSTMENT', 1]]);
    expect(closed).toMatchObject({ sum: 0, locked: true });
    await expectLedger('s6', 'neg', 2027, [['ADJUSTMENT', -1]]);
  });

  it('6b — plafond 0, refus tardif : la libération rembourse la dette', async () => {
    expect(await sumOf('s6b', 'cap0', 2027)).toBe(-1);
    await decide('s6b', 'reject');
    await expectLedger('s6b', 'cap0', 2026, [['ALLOCATION', 10], ['CONSUMPTION', -10], ['RESERVATION', -1], ['ADJUSTMENT', 1], ['RESERVATION_RELEASE', 1], ['ADJUSTMENT', -1]]);
    expect(await sumOf('s6b', 'cap0', 2027)).toBe(0);
  });

  it('7 — 2025 et 2026 clos : une libération tardive sur 2025 cascade jusqu’à 2027', async () => {
    expect(await sumOf('s7', 'late', 2027)).toBe(8);
    await decide('s7', 'reject');
    await expectLedger('s7', 'late', 2025, [['ALLOCATION', 10], ['RESERVATION', -2], ['CARRYOVER_OUT', -8], ['RESERVATION_RELEASE', 2], ['CARRYOVER_OUT', -2]]);
    await expectLedger('s7', 'late', 2026, [['CARRYOVER', 8], ['CARRYOVER_OUT', -8], ['CARRYOVER', 2], ['CARRYOVER_OUT', -2]]);
    expect(await sumOf('s7', 'late', 2027)).toBe(10);
  });

  it('8 — l’année en cours ne se clôt pas ; rejouer 2026 n’écrit rien', async () => {
    const count = () => db.leaveBalanceTransaction.count({ where: { account: { user: { organizationId } } } });
    const before = await count();
    await expect(closeYear(organizationId, 2027, admin.id)).rejects.toMatchObject({ code: 'closeout_year_not_finished', status: 409 });
    expect(await db.closeoutRun.findUnique({ where: { organizationId_year: { organizationId, year: 2027 } } })).toBeNull();
    await closeYear(organizationId, 2026, admin.id);
    expect(await count()).toBe(before);
  });

  it('9 — compte verrouillé par l’ancien modèle : la libération est reportée sans toucher à sa somme', async () => {
    expect(await sumOf('s9', 'none', 2027)).toBe(8);
    await decide('s9', 'reject');
    const old = await expectLedger('s9', 'none', 2026, [['ALLOCATION', 10], ['RESERVATION', -2], ['RESERVATION_RELEASE', 2], ['CARRYOVER_OUT', -2]]);
    expect(old.sum).toBe(8);
    expect(await sumOf('s9', 'none', 2027)).toBe(10);
  });

  it('10 — comptes gelés : le refus tardif et son report passent malgré le gel', async () => {
    expect(await sumOf('s10', 'none', 2027)).toBe(7);
    await decide('s10', 'reject');
    const frozen = await expectLedger('s10', 'none', 2026, [['ALLOCATION', 10], ['RESERVATION', -3], ['CARRYOVER_OUT', -7], ['RESERVATION_RELEASE', 3], ['CARRYOVER_OUT', -3]]);
    expect(frozen).toMatchObject({ sum: 0, frozen: true });
    expect(await sumOf('s10', 'none', 2027)).toBe(10);
  });

  it('équivalence — un refus donne les mêmes soldes avant ou après la clôture', async () => {
    await decide('eqB', 'reject');
    for (const key of ['eqA', 'eqB']) expect(await sumOf(key, 'cap5', 2026)).toBe(0);
    expect(await sumOf('eqB', 'cap5', 2027)).toBe(await sumOf('eqA', 'cap5', 2027));
    expect(await sumOf('eqA', 'cap5', 2027)).toBe(5);
  });

  it('équivalence — une approbation à durée égale donne les mêmes soldes avant ou après la clôture', async () => {
    await decide('eqD', 'approve');
    for (const key of ['eqC', 'eqD']) expect(await sumOf(key, 'cap5', 2026)).toBe(0);
    expect(await sumOf('eqD', 'cap5', 2027)).toBe(await sumOf('eqC', 'cap5', 2027));
    expect(await sumOf('eqC', 'cap5', 2027)).toBe(5);
  });

  it('garde — une écriture sur un exercice clos hors withSerializable est refusée, sans trace', async () => {
    const account = await db.leaveBalanceAccount.findUniqueOrThrow({ where: { userId_leaveTypeId_periodStart: { userId: people.s1.id, leaveTypeId: types.none, periodStart: '2026-01-01' } } });
    await expect(db.$transaction((tx) => postTransaction(tx, { accountId: account.id, type: 'ADJUSTMENT', quantity: 1, effectiveDate: '2026-12-31' })))
      .rejects.toThrow('hors withSerializable');
    expect((await ledger('s1', 'none', 2026)).sum).toBe(0);
  });

  it('garde — un crédit nouveau sur un exercice clos est refusé avec period_closed', async () => {
    await expect(withSerializable(async (tx) => {
      const account = await ensureAccount(tx, people.s1.id, types.none, 2026);
      await postTransaction(tx, { accountId: account.id, type: 'ALLOCATION', quantity: 1, effectiveDate: '2026-12-31' });
    })).rejects.toMatchObject({ code: 'period_closed', status: 409 });
    expect((await ledger('s1', 'none', 2026)).sum).toBe(0);
  });

  it('export de provision : un arrêté au 31/12 voit encore l’exercice clos, une date invalide est refusée', async () => {
    auth.requireUser.mockResolvedValue({ id: admin.id, organizationId, timezone: 'Europe/Paris' });
    const response = await provisionExport(new Request('http://tempo.test/api/v1/exports/provision?asOf=2026-12-31'), { params: Promise.resolve({}) });
    expect(response.status).toBe(200);
    const rows = readSemicolonCsv(await response.text());
    const row = (key: string, code: string) => rows.find((line) => line[0] === people[key].email && line[2] === code);
    expect(row('s1', 'T-none')?.at(-1)).toBe('10.00');
    expect(row('s2', 'T-cap5')?.at(-1)).toBe('5.00');
    const invalid = await provisionExport(new Request('http://tempo.test/api/v1/exports/provision?asOf=2026-02-31'), { params: Promise.resolve({}) });
    expect(invalid.status).toBe(400);
  });

  it('invariant — tout compte 2025 ou 2026 clos par le nouveau modèle reste à somme nulle', async () => {
    const accounts = await db.leaveBalanceAccount.findMany({ where: { user: { organizationId }, periodStart: { in: ['2025-01-01', '2026-01-01'] }, NOT: { userId: people.s9.id, periodStart: '2026-01-01' } },
      include: { transactions: { select: { quantity: true } } } });
    expect(accounts.length).toBeGreaterThan(15);
    for (const account of accounts) {
      expect(account.locked).toBe(true);
      expect(account.transactions.reduce((sum, row) => sum + Number(row.quantity), 0)).toBe(0);
    }
  });

  // Dernier : l'allocation sur 2027 modifie les soldes 2027 des autres scénarios.
  it('allocation groupée : année close refusée, comptes gelés ignorés, soumission rejouée sans doublon', async () => {
    auth.requireUser.mockResolvedValue({ id: admin.id, organizationId, timezone: 'Europe/Paris' });
    const base = { leaveTypeId: types.none, quantity: 2, reason: 'Allocation de test', clientRequestId: crypto.randomUUID() };
    expect(await previewBulkAllocateAction({ ...base, year: 2026 })).toMatchObject({ ok: false, error: expect.stringContaining('exercice 2026 est clos') });
    for (const quantity of [0, -1, 2.3]) expect(await previewBulkAllocateAction({ ...base, year: 2027, quantity })).toMatchObject({ ok: false });
    const preview = await previewBulkAllocateAction({ ...base, year: 2027 });
    if (!preview.ok) throw new Error(preview.error);
    const allocations = () => db.leaveBalanceTransaction.count({ where: { sourceKey: { startsWith: `admin-allocation:${organizationId}:${admin.id}:${base.clientRequestId}:` } } });
    const first = await allocateBulkAction({ ...base, year: 2027, previewHash: preview.preview.previewHash });
    expect(first).toMatchObject({ ok: true, message: expect.stringContaining('1 compte(s) gelé(s) ou verrouillé(s) ignoré(s) : Scénario s10') });
    const written = await allocations();
    expect(written).toBeGreaterThan(20);
    expect(await allocateBulkAction({ ...base, year: 2027, previewHash: preview.preview.previewHash })).toMatchObject({ ok: true, message: expect.stringContaining(`${written} déjà enregistrée(s)`) });
    expect(await allocations()).toBe(written);
    expect(await sumOf('s10', 'none', 2027)).toBe(10);
    expect(await sumOf('s1', 'none', 2027)).toBe(12);
  });
});
