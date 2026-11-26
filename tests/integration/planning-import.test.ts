import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db } from '@/server/db';
import type { SessionUser } from '@/server/auth';
import { diffDays, isoWeekday } from '@/lib/dates';
import type { ExcelCell, ExcelSheet } from '@/server/domain/excel-reconciliation';
import { applyPlanningImport, previewPlanningImport, type PlanningImportSettings } from '@/server/services/planning-import';
import { withSerializable } from '@/server/services/transactions';
import { createTemplateTenant, deleteTemplateTenant } from '../helpers/template-tenant';

const RED = 'AA0011';
const run = `planning-${Date.now()}`;

/** Janvier 2030 au format SAUGE : rouge = absent, gris = week-end, sinon l'affectation « M ». */
function january(people: Array<[string, string[]]>): ExcelSheet {
  const days = diffDays('2030-01-01', '2030-02-01');
  const rows: ExcelCell[][] = [[{ text: 'Janvier 2030' }, ...Array.from({ length: days }, (_, index) => [{ text: String(index + 1) }, { text: '' }]).flat()]];
  for (const [name, absent] of people) {
    const row: ExcelCell[] = [{ text: name }];
    for (let day = 1; day <= days; day++) {
      const date = `2030-01-${String(day).padStart(2, '0')}`;
      for (const half of [0, 1]) {
        row.push(absent.includes(`${date}|${half}`) ? { text: '', color: RED } : isoWeekday(date) >= 6 ? { text: '', color: 'D9D9D9' } : { text: 'M' });
      }
    }
    rows.push(row);
  }
  return { name: '2030', rows };
}
const full = (...dates: string[]) => dates.flatMap((date) => [`${date}|0`, `${date}|1`]);

describe.skipIf(!process.env.DATABASE_URL)('import du planning : transaction, droits et tenants réels', () => {
  let organizationId = '';
  let foreignOrgId = '';
  let actor: SessionUser;
  let employee: SessionUser;
  let aliceId = '';
  let settings: PlanningImportSettings;
  // Alice est absente le 1er (férié), le 2, le 3 (déjà dans Tempo) et le 4 ; Bruno n'a pas de compte.
  const sheet = january([
    ['Alice', full('2030-01-01', '2030-01-02', '2030-01-03', '2030-01-04')],
    ['Bruno', ['2030-01-07|1', ...full('2030-01-08')]],
  ]);

  beforeAll(async () => {
    organizationId = await createTemplateTenant(2030);
    foreignOrgId = await createTemplateTenant(2030);
    const admin = await db.user.findFirstOrThrow({ where: { organizationId, role: 'ADMIN' } });
    await db.userPermissionOverride.createMany({ data: ['user.manage', 'role.manage', 'request.approve.any'].map((permission) => ({ userId: admin.id, permission, effect: 'ALLOW' as const })) });
    actor = admin;
    employee = await db.user.create({ data: { organizationId, email: `${run}-employee@example.invalid`, firstName: 'Employé', lastName: 'Synthétique' } });
    aliceId = (await db.user.create({ data: { organizationId, email: `${run}-alice@example.invalid`, firstName: 'Alice', lastName: 'Martin' } })).id;
    // Homonyme dans une autre organisation : ne doit jamais être rapproché.
    await db.user.create({ data: { organizationId: foreignOrgId, email: `${run}-bruno@example.invalid`, firstName: 'Bruno', lastName: 'Étranger' } });
    const cp = await db.leaveType.findFirstOrThrow({ where: { organizationId, code: 'CP' } });
    await db.leaveRequest.create({ data: { organizationId, userId: aliceId, leaveTypeId: cp.id, startDate: '2030-01-03', endDate: '2030-01-03', chargedQuantity: 1, status: 'APPROVED' } });
    settings = {
      sheet: 0, year: null, teamId: null, from: '2030-01-01', to: '2030-01-31', absenceColors: [RED], codeTypes: { M: null },
      defaultLeaveTypeId: cp.id, createMissing: true, excluded: [],
    };
  }, 60_000);

  afterAll(async () => {
    for (const id of [organizationId, foreignOrgId].filter(Boolean)) {
      await db.importJob.deleteMany({ where: { organizationId: id } });
      await db.userPermissionOverride.deleteMany({ where: { user: { organizationId: id } } });
      await deleteTemplateTenant(id);
    }
  }, 60_000);

  it('refuse sans les trois droits, sans rien écrire', async () => {
    const preview = await previewPlanningImport(actor, sheet, settings);
    await expect(withSerializable((tx) => applyPlanningImport(employee, sheet, settings, { fingerprint: preview.fingerprint, filename: 'planning.xlsx', fileHash: 'a'.repeat(64) }, tx)))
      .rejects.toMatchObject({ status: 403 });
    expect(await db.importJob.count({ where: { organizationId } })).toBe(0);
  });

  it('refuse un enregistrement qui ne correspond plus à l’aperçu', async () => {
    await expect(withSerializable((tx) => applyPlanningImport(actor, sheet, settings, { fingerprint: 'b'.repeat(64), filename: 'planning.xlsx', fileHash: 'a'.repeat(64) }, tx)))
      .rejects.toMatchObject({ code: 'planning_changed', status: 409 });
  });

  it('crée les comptes manquants et les absences validées, sans décompte de solde ni chevauchement', async () => {
    const preview = await previewPlanningImport(actor, sheet, settings);
    expect(preview.people.map((person) => [person.name, person.decision])).toEqual([['Alice', 'existing'], ['Bruno', 'new']]);
    expect(preview.people[1].account).toMatch(/^bruno(\.\d+)?@tempo\.local$/);
    expect(preview.totals).toMatchObject({ requests: 3, days: 3.5, alreadyInTempo: 2, nonWorkedIgnored: 2, created: 1 });

    const result = await withSerializable((tx) => applyPlanningImport(actor, sheet, settings, { fingerprint: preview.fingerprint, filename: 'planning.xlsx', fileHash: 'a'.repeat(64) }, tx), { timeout: 60_000 });
    expect(result).toMatchObject({ applied: true, createdRequests: 3, createdDays: 3.5 });
    expect(result.createdAccounts).toHaveLength(1);

    const bruno = await db.user.findUniqueOrThrow({ where: { email: result.createdAccounts[0].email } });
    expect(bruno).toMatchObject({ organizationId, firstName: 'Bruno', displayName: 'Bruno', role: 'EMPLOYEE', mustChangePassword: true, primaryTeamId: null });
    expect(await db.userAclRole.count({ where: { userId: bruno.id } })).toBeGreaterThan(0);

    const imported = await db.leaveRequest.findMany({
      where: { organizationId, publicComment: 'Repris du planning Excel' },
      orderBy: [{ userId: 'asc' }, { startDate: 'asc' }],
      select: { id: true, userId: true, startDate: true, endDate: true, startPart: true, endPart: true, chargedQuantity: true, status: true },
    });
    const byPerson = (userId: string) => imported.filter((request) => request.userId === userId)
      .map(({ startDate, startPart, endDate, endPart, chargedQuantity, status }) => [startDate, startPart, endDate, endPart, Number(chargedQuantity), status]);
    expect(byPerson(aliceId)).toEqual([['2030-01-02', 'FULL', '2030-01-02', 'FULL', 1, 'APPROVED'], ['2030-01-04', 'FULL', '2030-01-04', 'FULL', 1, 'APPROVED']]);
    expect(byPerson(bruno.id)).toEqual([['2030-01-07', 'AFTERNOON', '2030-01-08', 'FULL', 1.5, 'APPROVED']]);
    expect(await db.leaveBalanceTransaction.count({ where: { requestId: { in: imported.map((request) => request.id) } } })).toBe(0);
    expect(await db.leaveRequestEvent.count({ where: { requestId: { in: imported.map((request) => request.id) }, type: 'imported_from_planning' } })).toBe(3);

    const job = await db.importJob.findFirstOrThrow({ where: { organizationId } });
    expect(job).toMatchObject({ type: 'absences', status: 'APPLIED', validRows: 3 });
    const event = await db.auditEvent.findFirstOrThrow({ where: { organizationId, action: 'planning.import_apply' } });
    // Le journal compte, il ne nomme personne.
    expect(JSON.stringify(event.data)).not.toMatch(/Alice|Bruno/);
    expect(await db.leaveRequest.count({ where: { organizationId: foreignOrgId } })).toBe(0);
  }, 60_000);

  it('rejouer le même planning ne recrée ni compte ni absence', async () => {
    const preview = await previewPlanningImport(actor, sheet, settings);
    expect(preview.people.map((person) => person.decision)).toEqual(['existing', 'existing']);
    // 6 demi-journées d'Alice (dont les 2 du 3, déjà là avant) et 3 de Bruno.
    expect(preview.totals).toMatchObject({ requests: 0, created: 0, alreadyInTempo: 9 });
    const result = await withSerializable((tx) => applyPlanningImport(actor, sheet, settings, { fingerprint: preview.fingerprint, filename: 'planning.xlsx', fileHash: 'a'.repeat(64) }, tx));
    expect(result.applied).toBe(false);
    expect(await db.importJob.count({ where: { organizationId } })).toBe(1);
  }, 60_000);
});
