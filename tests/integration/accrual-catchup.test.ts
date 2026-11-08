import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import type { User } from '@/generated/prisma/client';
import { db } from '@/server/db';
import { previewAccrualCatchup, applyAccrualCatchup } from '@/server/services/accrual-catchup';
import { runMonthlyAccrual } from '@/server/services/accrual';
import * as accrualEntry from '@/server/services/accrual-entry';
import { postTransaction } from '@/server/services/balances';
import { withTestLedgerCleanup } from '../helpers/test-db-cleanup';

describe.skipIf(!process.env.DATABASE_URL)('rattrapage des acquisitions sur PostgreSQL', () => {
  let organizationId: string, leaveTypeId: string, policyId: string;
  let admin: User, user: User;
  const year = new Date().getUTCFullYear() - 1;
  const fromMonth = `${year - 1}-12`, toMonth = `${year}-01`;
  const input = () => ({ fromMonth, toMonth, userId: user.id, leaveTypeId });
  beforeEach(async () => {
    vi.stubEnv('TEMPO_ENV', 'dev');
    const run = randomUUID();
    organizationId = (await db.organization.create({ data: { name: 'Rattrapage synthétique', slug: `catchup-${run}` } })).id;
    admin = await db.user.create({ data: { organizationId, email: `admin-${run}@test.local`, firstName: 'Admin', lastName: 'Test', role: 'ADMIN' } });
    user = await db.user.create({ data: { organizationId, email: `user-${run}@test.local`, firstName: 'Personne', lastName: 'Test' } });
    const type = await db.leaveType.create({ data: { organizationId, code: 'CATCHUP', label: 'Rattrapage', policies: { create: { name: 'Taux', accrualRate: 2.5 } } }, include: { policies: true } });
    leaveTypeId = type.id; policyId = type.policies[0].id;
  });
  afterEach(async () => {
    await db.auditEvent.deleteMany({ where: { organizationId } });
    await withTestLedgerCleanup((tx) => tx.leaveBalanceTransaction.deleteMany({ where: { account: { user: { organizationId } } } }));
    await db.leaveBalanceAccount.deleteMany({ where: { user: { organizationId } } });
    await db.closeoutRun.deleteMany({ where: { organizationId } });
    await db.leavePolicy.deleteMany({ where: { leaveType: { organizationId } } });
    await db.leaveType.deleteMany({ where: { organizationId } });
    await db.user.deleteMany({ where: { organizationId } });
    await db.organization.delete({ where: { id: organizationId } });
    vi.unstubAllEnvs();
  });
  const entries = () => db.leaveBalanceTransaction.findMany({ where: { account: { userId: user.id, leaveTypeId }, type: 'ACCRUAL' }, orderBy: { effectiveDate: 'asc' } });
  const approval = (plan: { hash: string; environment: string }) => ({ hash: plan.hash, environment: plan.environment, confirmed: true });

  it('prévisualise sans mutation puis crédite décembre/janvier une fois, même après réponse perdue', async () => {
    const plan = await previewAccrualCatchup(admin, input());
    expect(plan.summary).toEqual({ ready: 2, days: 5, alreadyPosted: 0, excluded: 0 });
    expect(plan.rows.map((row) => row.periodStart)).toEqual([`${year - 1}-01-01`, `${year}-01-01`]);
    expect(await db.leaveBalanceAccount.count({ where: { userId: user.id } })).toBe(0);
    expect(await db.auditEvent.count({ where: { organizationId } })).toBe(0);
    expect(await applyAccrualCatchup(admin, input(), approval(plan))).toMatchObject({ posted: 2, alreadyPosted: 0, excluded: 0, failed: 0 });
    expect(await applyAccrualCatchup(admin, input(), approval(plan))).toMatchObject({ posted: 0, alreadyPosted: 2, failed: 0 });
    expect(await entries()).toHaveLength(2);
    expect(await db.auditEvent.count({ where: { organizationId, action: 'balance.accrual' } })).toBe(2);
  });
  it('ne double pas un rattrapage lancé simultanément avec le job mensuel', async () => {
    const plan = await previewAccrualCatchup(admin, input());
    await Promise.all([applyAccrualCatchup(admin, input(), approval(plan)), applyAccrualCatchup(admin, input(), approval(plan)), runMonthlyAccrual(`${fromMonth}-20`, organizationId)]);
    expect(await entries()).toHaveLength(2);
    expect(await db.auditEvent.count({ where: { organizationId, action: 'balance.accrual', subjectId: user.id } })).toBe(2);
  });
  it('reconnaît aussi une acquisition historique sans clé', async () => {
    const account = await db.leaveBalanceAccount.create({ data: { userId: user.id, leaveTypeId, periodStart: `${year - 1}-01-01`, periodEnd: `${year - 1}-12-31` } });
    await db.$transaction((tx) => postTransaction(tx, { accountId: account.id, type: 'ACCRUAL', quantity: 2.5, effectiveDate: `${fromMonth}-15` }));
    expect((await previewAccrualCatchup(admin, input())).summary).toMatchObject({ ready: 1, alreadyPosted: 1 });
  });
  it.each(['locked', 'frozen'] as const)('exclut un compte %s, sans le rouvrir, et traite l’autre mois', async (flag) => {
    const account = await db.leaveBalanceAccount.create({ data: { userId: user.id, leaveTypeId, periodStart: `${year - 1}-01-01`, periodEnd: `${year - 1}-12-31`, [flag]: true } });
    const plan = await previewAccrualCatchup(admin, input());
    expect(plan.rows[0].status).toBe('PROTECTED');
    expect(await applyAccrualCatchup(admin, input(), approval(plan))).toMatchObject({ posted: 1, excluded: 1, failed: 0 });
    expect((await db.leaveBalanceAccount.findUniqueOrThrow({ where: { id: account.id } }))[flag]).toBe(true);
  });
  it('une clôture terminée protège aussi un compte non encore créé', async () => {
    await db.closeoutRun.create({ data: { organizationId, year: year - 1, status: 'COMPLETED' } });
    const plan = await previewAccrualCatchup(admin, input());
    expect(plan.rows[0].status).toBe('PROTECTED');
    await applyAccrualCatchup(admin, input(), approval(plan));
    expect(await db.leaveBalanceAccount.count({ where: { userId: user.id, periodStart: `${year - 1}-01-01` } })).toBe(0);
  });
  it('utilise les taux datés sans déduire une date d’embauche de User.createdAt', async () => {
    await db.leavePolicy.update({ where: { id: policyId }, data: { validTo: `${year - 1}-12-31` } });
    await db.leavePolicy.create({ data: { leaveTypeId, name: 'Nouveau taux', accrualRate: 3, validFrom: `${year}-01-01` } });
    const plan = await previewAccrualCatchup(admin, input());
    expect(plan.rows.map((row) => row.quantity)).toEqual([2.5, 3]);
    await applyAccrualCatchup(admin, input(), approval(plan));
    expect((await entries()).map((row) => Number(row.quantity))).toEqual([2.5, 3]);
  });
  it('refuse un aperçu caduc et les confirmations manquantes ou d’un autre environnement', async () => {
    const plan = await previewAccrualCatchup(admin, input());
    await expect(applyAccrualCatchup(admin, input(), { ...approval(plan), confirmed: false })).rejects.toMatchObject({ code: 'confirmation_required' });
    await expect(applyAccrualCatchup(admin, input(), { ...approval(plan), environment: 'prod' })).rejects.toMatchObject({ code: 'wrong_environment' });
    await db.leavePolicy.update({ where: { id: policyId }, data: { accrualRate: 3 } });
    await expect(applyAccrualCatchup(admin, input(), approval(plan))).rejects.toMatchObject({ code: 'accrual_preview_changed' });
    expect(await entries()).toHaveLength(0);
  });
  it('revalide le droit et le tenant côté serveur, même avec un acteur falsifié', async () => {
    await expect(previewAccrualCatchup({ ...user, role: 'ADMIN', isSuperAdmin: true }, input())).rejects.toMatchObject({ code: 'forbidden' });
    await expect(previewAccrualCatchup({ ...admin, organizationId: 'foreign' }, input())).rejects.toMatchObject({ code: 'forbidden' });
    await expect(previewAccrualCatchup(admin, { ...input(), userId: 'foreign' })).rejects.toMatchObject({ code: 'not_found' });
    await expect(previewAccrualCatchup(admin, { ...input(), leaveTypeId: 'foreign' })).rejects.toMatchObject({ code: 'not_found' });
    const plan = await previewAccrualCatchup(admin, input());
    await db.user.update({ where: { id: admin.id }, data: { status: 'DISABLED' } });
    await expect(applyAccrualCatchup(admin, input(), approval(plan))).rejects.toMatchObject({ code: 'forbidden' });
    expect(await entries()).toHaveLength(0);
  });
  it('explique un taux invalide ou une personne inactive sans crédit', async () => {
    await db.leavePolicy.update({ where: { id: policyId }, data: { accrualRate: 2.3 } });
    expect((await previewAccrualCatchup(admin, input())).rows.every((row) => row.status === 'INVALID_RATE')).toBe(true);
    await db.user.update({ where: { id: user.id }, data: { status: 'DISABLED' } });
    expect((await previewAccrualCatchup(admin, input())).rows.every((row) => row.status === 'INACTIVE')).toBe(true);
    expect(await entries()).toHaveLength(0);
  });
  it('limite le nombre de lignes avant toute écriture', async () => {
    await db.user.createMany({ data: Array.from({ length: 42 }, (_, index) => ({ organizationId, email: `${organizationId}-${index}@test.local`, firstName: 'Volume', lastName: String(index) })) });
    await expect(previewAccrualCatchup(admin, { fromMonth: `${year - 1}-02`, toMonth, leaveTypeId })).rejects.toMatchObject({ code: 'accrual_range_too_large' });
    expect(await db.leaveBalanceAccount.count({ where: { user: { organizationId } } })).toBe(0);
  });
  it('isole un échec et reprend les lignes restantes sans doubler le crédit réussi', async () => {
    const plan = await previewAccrualCatchup(admin, input());
    const failure = vi.spyOn(accrualEntry, 'creditMonthlyAccrual').mockRejectedValueOnce(new Error('motif privé à ne pas exposer'));
    try {
      const first = await applyAccrualCatchup(admin, input(), approval(plan));
      expect(first).toMatchObject({ posted: 1, failed: 1, failedRows: [{ userId: user.id, leaveTypeId, month: fromMonth, code: 'account_failed' }] });
      expect(JSON.stringify(first)).not.toContain('motif privé');
    } finally { failure.mockRestore(); }
    expect(await applyAccrualCatchup(admin, input(), approval(plan))).toMatchObject({ posted: 1, alreadyPosted: 1, failed: 0 });
    expect(await entries()).toHaveLength(2);
  });

  it('le CLI réel exige un aperçu et la confirmation de l’environnement', async () => {
    const args = ['node_modules/tsx/dist/cli.mjs', 'scripts/accrual-catchup.ts', '--organization', organizationId, '--actor', admin.id, '--user', user.id, '--leave-type', leaveTypeId, '--from', fromMonth, '--to', toMonth];
    const run = promisify(execFile);
    const preview = JSON.parse((await run(process.execPath, [...args, '--dry-run'])).stdout);
    expect(preview.mode).toBe('dry-run');
    expect(preview.summary.ready).toBe(2);
    expect(await entries()).toHaveLength(0);
    await expect(run(process.execPath, [...args, '--apply', '--confirm-hash', preview.hash, '--confirm-env', 'prod'])).rejects.toMatchObject({ code: 1 });
    expect(await entries()).toHaveLength(0);
    const applied = JSON.parse((await run(process.execPath, [...args, '--apply', '--confirm-hash', preview.hash, '--confirm-env', 'dev'])).stdout);
    expect(applied).toMatchObject({ mode: 'apply', posted: 2, failed: 0 });
    expect(await entries()).toHaveLength(2);
  }, 20_000);

});
