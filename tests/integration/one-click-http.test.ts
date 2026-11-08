import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { NextRequest } from 'next/server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { User } from '@/generated/prisma/client';
import { db } from '@/server/db';
import { GET, POST } from '@/app/api/v1/decisions/one-click/route';
import { forgeOneClickToken } from '@/server/services/notify-emails';
import { createRequest, submitRequest } from '@/server/services/leave-requests';
import { ensureAccount, postTransaction } from '@/server/services/balances';
import { withSerializable } from '@/server/services/transactions';
import { addDays, todayISO } from '@/lib/dates';
import { __resetRateLimitForTests } from '@/lib/rate-limit';
import { saturdayMarkers, weekdayOnOrAfter, yearsAroundToday } from '../helpers/holiday-years';
import { withTestLedgerCleanup } from '../helpers/test-db-cleanup';

/** Vraies requêtes HTTP sur loopback, jetons signés et services PostgreSQL.
 * Aucun service métier ni contrôle ACL n’est remplacé. Aucun SMTP n’est lancé. */
describe.skipIf(!process.env.DATABASE_URL)('décisions par courriel : HTTP, concurrence, droits et grand livre', () => {
  let origin: string, org: string, typeId: string, policyId: string;
  let manager: User, employee: User, admin: User;
  const foreignOrgs: string[] = [];
  const server = createServer(async (request, response) => {
    try {
      let body = ''; for await (const chunk of request) body += chunk.toString();
      const input = new NextRequest(new URL(request.url!, origin), { method: request.method,
        headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-for': '192.0.2.95' },
        ...(request.method === 'POST' ? { body } : {}) });
      const output = await (request.method === 'POST' ? POST : GET)(input);
      response.writeHead(output.status, Object.fromEntries(output.headers)); response.end(await output.text());
    } catch { response.writeHead(500); response.end('fixture_error'); }
  });
  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((resolve, reject) => { server.close((error) => error ? reject(error) : resolve()); server.closeAllConnections(); }));
  beforeEach(async () => {
    __resetRateLimitForTests(); vi.stubEnv('MAIL_ACTION_SECRET', randomBytes(32).toString('base64url'));
    const run = randomUUID();
    org = (await db.organization.create({ data: { name: 'HTTP synthétique', slug: run, timezone: 'Europe/Paris' } })).id;
    const person = (role: 'ADMIN' | 'MANAGER' | 'EMPLOYEE', managerId?: string) => db.user.create({ data: {
      organizationId: org, email: `${run}-${role}@test.local`, firstName: role, lastName: 'Test', role, managerId,
    } });
    admin = await person('ADMIN'); manager = await person('MANAGER', admin.id); employee = await person('EMPLOYEE', manager.id);
    await db.holidayCalendar.create({ data: { organizationId: org, name: 'Calendrier synthétique', holidays: { create: saturdayMarkers(yearsAroundToday()) } } });
    typeId = (await db.leaveType.create({ data: { organizationId: org, code: 'CP', label: 'Droits synthétiques' } })).id;
    policyId = (await db.leavePolicy.create({ data: { leaveTypeId: typeId, name: 'Politique de test' } })).id;
  });
  afterEach(async () => {
    const ids = [org, ...foreignOrgs.splice(0)], where = { organizationId: { in: ids } };
    await withTestLedgerCleanup((tx) => tx.leaveBalanceTransaction.deleteMany({ where: { account: { user: where } } }));
    await db.approvalStep.deleteMany({ where: { leaveRequest: where } }); await db.leaveRequest.deleteMany({ where });
    await db.leaveBalanceAccount.deleteMany({ where: { user: where } });
    await db.emailOutbox.deleteMany({ where }); await db.notification.deleteMany({ where: { user: where } }); await db.auditEvent.deleteMany({ where });
    await db.user.deleteMany({ where }); await db.leavePolicy.deleteMany({ where: { leaveType: where } }); await db.leaveType.deleteMany({ where });
    await db.holidayCalendar.deleteMany({ where }); await db.organization.deleteMany({ where: { id: { in: ids } } });
    __resetRateLimitForTests(); vi.unstubAllEnvs();
  });
  async function pending() {
    const date = weekdayOnOrAfter(addDays(todayISO(), 30));
    await withSerializable(async (tx) => {
      const account = await ensureAccount(tx, employee.id, typeId, Number(date.slice(0, 4)));
      await postTransaction(tx, { accountId: account.id, type: 'ALLOCATION', quantity: 20, effectiveDate: date });
    });
    const draft = await createRequest(employee, { leaveTypeId: typeId, startDate: date, endDate: date, startPart: 'FULL', endPart: 'FULL' });
    return submitRequest(employee, draft.id);
  }
  function token(row: { id: string; version: number }, approver = manager.id, action: 'approve' | 'reject' = 'approve', now?: number) {
    return forgeOneClickToken({ requestId: row.id, version: row.version, approverId: approver, action }, now);
  }
  async function call(value: string, method = 'POST') {
    const url = new URL('/api/v1/decisions/one-click', origin);
    if (method === 'GET') url.searchParams.set('token', value);
    const response = await fetch(url, { method, redirect: 'manual', ...(method === 'POST' ? {
      headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token: value }),
    } : {}) });
    expect(response.status).toBe(303);
    return new URL(response.headers.get('location')!);
  }
  const request = (id: string) => db.leaveRequest.findUniqueOrThrow({ where: { id } });
  const ledger = (id: string) => db.leaveBalanceTransaction.findMany({ where: { requestId: id }, orderBy: { type: 'asc' } });

  it('un scanner GET ne décide rien ; deux POST simultanés et leurs rejeux ne consomment qu’une fois', async () => {
    const row = await pending(), signed = token(row), before = await ledger(row.id);
    const confirmation = await call(signed, 'GET');
    expect(confirmation.pathname).toBe('/decision-email'); expect(confirmation.searchParams.get('token')).toBe(signed);
    expect(await ledger(row.id)).toEqual(before); expect(await request(row.id)).toMatchObject({ status: 'PENDING', version: row.version });
    const outcomes = await Promise.all([call(signed), call(signed)]);
    expect(outcomes.map((url) => url.searchParams.get('result')).sort()).toEqual(['approuvee', 'lien-expire']);
    expect((await call(signed)).searchParams.get('result')).toBe('lien-expire');
    expect(await request(row.id)).toMatchObject({ status: 'APPROVED', version: row.version + 1 });
    expect((await ledger(row.id)).map((entry) => [entry.type, Number(entry.quantity)])).toEqual([
      ['RESERVATION', -1], ['RESERVATION_RELEASE', 1], ['CONSUMPTION', -1],
    ]);
    expect(await db.auditEvent.count({ where: { organizationId: org, subjectId: row.id, action: 'leave_request.approve' } })).toBe(1);
  });
  it('le jeton de première étape ne décide jamais la suivante, même après un double clic', async () => {
    await db.leavePolicy.update({ where: { id: policyId }, data: { extraApprovalThresholdDays: 0.5 } });
    const row = await pending(), signed = token(row);
    expect(await db.approvalStep.count({ where: { leaveRequestId: row.id } })).toBe(2);
    expect((await call(signed)).searchParams.get('result')).toBe('approuvee');
    expect((await call(signed)).searchParams.get('result')).toBe('lien-expire');
    const next = await request(row.id); expect(next.status).toBe('PENDING'); expect(next.version).toBe(row.version + 1);
    expect(await db.approvalStep.count({ where: { leaveRequestId: row.id, status: 'APPROVED' } })).toBe(1);
    expect(await db.leaveBalanceTransaction.count({ where: { requestId: row.id, type: 'CONSUMPTION' } })).toBe(0);
    expect((await call(token(next, admin.id))).searchParams.get('result')).toBe('approuvee');
    expect((await request(row.id)).status).toBe('APPROVED');
  });
  it.each(['disabled', 'deleted', 'revoked'] as const)('relit le compte et les droits après émission du lien (%s)', async (change) => {
    const row = await pending(), signed = token(row);
    if (change === 'revoked') await db.userPermissionOverride.createMany({ data: ['request.approve.team', 'request.approve.any'].map((permission) => ({ userId: manager.id, permission, effect: 'DENY' as const })) });
    else await db.user.update({ where: { id: manager.id }, data: change === 'disabled' ? { status: 'DISABLED' } : { deletedAt: new Date() } });
    expect((await call(signed)).searchParams.get('result')).toBe(change === 'revoked' ? 'lien-expire' : 'lien-invalide');
    expect((await request(row.id)).status).toBe('PENDING'); expect(await ledger(row.id)).toHaveLength(1);
  });
  it('un approbateur d’un autre tenant ne peut décider, même superadministrateur', async () => {
    const row = await pending();
    const other = await db.organization.create({ data: { name: 'Autre HTTP', slug: randomUUID() } }); foreignOrgs.push(other.id);
    const foreign = await db.user.create({ data: { organizationId: other.id, email: `${randomUUID()}@test.local`, firstName: 'Autre', lastName: 'Test', isSuperAdmin: true } });
    expect((await call(token(row, foreign.id))).searchParams.get('result')).toBe('lien-expire');
    expect((await request(row.id)).status).toBe('PENDING'); expect(await ledger(row.id)).toHaveLength(1);
  });
  it('un refus GET ou POST conduit au commentaire obligatoire sans mutation', async () => {
    const row = await pending(), signed = token(row, manager.id, 'reject');
    for (const method of ['GET', 'POST']) {
      const result = await call(signed, method);
      expect(result.pathname).toBe('/login'); expect(result.searchParams.get('next')).toBe(`/validations/${row.id}?refus=1`);
    }
    expect((await request(row.id)).status).toBe('PENDING'); expect(await ledger(row.id)).toHaveLength(1);
  });
  it('refuse un jeton altéré, expiré ou émis dans un autre environnement', async () => {
    const row = await pending(), signed = token(row), expired = token(row, manager.id, 'approve', Date.now() - 4 * 86400_000);
    vi.stubEnv('TEMPO_ENV', 'staging'); const foreign = token(row); vi.stubEnv('TEMPO_ENV', 'dev');
    for (const value of [signed + 'x', expired, foreign]) expect((await call(value)).searchParams.get('result')).toBe('lien-invalide');
    expect((await request(row.id)).status).toBe('PENDING'); expect(await ledger(row.id)).toHaveLength(1);
  });
});
