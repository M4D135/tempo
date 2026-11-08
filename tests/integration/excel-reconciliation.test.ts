import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db } from '@/server/db';
import type { SafeUser } from '@/server/auth';
import { compareTeamExcel } from '@/server/services/excel-reconciliation';
import type { ExcelMapping } from '@/server/domain/excel-reconciliation';

const run = `excel-scope-${Date.now()}`;
const mapping: ExcelMapping = { sheet: 0, format: 'grid', headerRow: 1, personColumn: 1, startColumn: 2, endColumn: 3,
  startPartColumn: 0, endPartColumn: 0, firstDateColumn: 2, absenceMarkers: 'ABS', absenceColors: [],
  from: '2030-01-07', to: '2030-01-11', includeWeekends: false };
const sheetFor = (names: string[], marks = ['']) => ({ name: 'Fixture locale', rows: [
  [{ text: 'Personne' }, ...marks.map((_, index) => ({ text: `2030-01-${String(7 + index).padStart(2, '0')}` }))],
  ...names.map((name) => [{ text: name }, ...marks.map((text) => ({ text }))]),
] });

describe.skipIf(!process.env.DATABASE_URL)('rapprochement Excel en lecture seule, ACL et tenants réels', () => {
  let organizationId = '';
  let foreignOrgId = '';
  let teamActor: SafeUser;
  let ownActor: SafeUser;
  let superActor: SafeUser;
  let currentMemberId = '';
  const people = new Map<string, string>();

  beforeAll(async () => {
    organizationId = (await db.organization.create({ data: { name: run, slug: run } })).id;
    foreignOrgId = (await db.organization.create({ data: { name: `${run}-foreign`, slug: `${run}-foreign` } })).id;
    teamActor = await db.user.create({ data: { organizationId, email: `${run}-manager@example.invalid`, firstName: 'Responsable', lastName: 'Synthétique' } });
    ownActor = await db.user.create({ data: { organizationId, email: `${run}-own@example.invalid`, firstName: 'Personnel', lastName: 'Synthétique' } });
    superActor = await db.user.create({ data: { organizationId, email: `${run}-root@example.invalid`, firstName: 'Admin', lastName: 'Synthétique', isSuperAdmin: true } });
    await db.userPermissionOverride.createMany({ data: [
      { userId: teamActor.id, permission: 'calendar.view.all', effect: 'DENY' },
      { userId: teamActor.id, permission: 'export.all', effect: 'ALLOW' },
      { userId: ownActor.id, permission: 'calendar.view.all', effect: 'DENY' },
      { userId: ownActor.id, permission: 'calendar.view.team', effect: 'DENY' },
    ] });
    const teamId = (await db.team.create({ data: { organizationId, name: 'Équipe synthétique', managerId: teamActor.id } })).id;
    const otherTeamId = (await db.team.create({ data: { organizationId, name: 'Autre équipe synthétique' } })).id;
    const foreignTeamId = (await db.team.create({ data: { organizationId: foreignOrgId, name: 'Équipe étrangère synthétique' } })).id;
    teamActor = await db.user.update({ where: { id: teamActor.id }, data: { primaryTeamId: teamId } });
    const typeId = (await db.leaveType.create({ data: { organizationId, code: 'EXCEL', label: 'Privé synthétique', requiresBalance: false } })).id;
    const foreignTypeId = (await db.leaveType.create({ data: { organizationId: foreignOrgId, code: 'EXCEL', label: 'Étranger synthétique', requiresBalance: false } })).id;
    for (const name of ['Principal', 'Secondaire', 'Expiré', 'Futur', 'Direct', 'Autre', 'Étranger', 'Désactivé']) {
      const foreign = name === 'Étranger';
      const user = await db.user.create({ data: { organizationId: foreign ? foreignOrgId : organizationId,
        email: `${run}-${people.size}@example.invalid`, firstName: name, lastName: 'Synthétique',
        primaryTeamId: foreign ? foreignTeamId : ['Principal', 'Désactivé'].includes(name) ? teamId : name === 'Autre' ? otherTeamId : null,
        managerId: name === 'Direct' ? teamActor.id : null, status: name === 'Désactivé' ? 'DISABLED' : 'ACTIVE' } });
      people.set(name, user.id);
      if (['Secondaire', 'Expiré', 'Futur'].includes(name)) {
        const membership = await db.teamMembership.create({ data: { teamId, userId: user.id,
          startDate: new Date(name === 'Futur' ? '2030-01-12T00:00:00Z' : '2030-01-01T00:00:00Z'),
          endDate: new Date(name === 'Expiré' ? '2030-01-06T23:59:59Z' : name === 'Futur' ? '2030-01-20T23:59:59Z' : '2030-01-11T23:59:59Z') } });
        if (name === 'Secondaire') currentMemberId = membership.id;
      }
      await db.leaveRequest.create({ data: { organizationId: user.organizationId, userId: user.id,
        leaveTypeId: foreign ? foreignTypeId : typeId, startDate: '2030-01-07', endDate: '2030-01-07',
        chargedQuantity: 1, status: 'APPROVED', privateReason: 'MOTIF_PRIVE_TEST', handoverNote: 'RELAIS_PRIVE_TEST' } });
    }
    for (const [date, status] of [['2030-01-08', 'CANCELLATION_PENDING'], ['2030-01-09', 'SHORTEN_PENDING'], ['2030-01-10', 'PENDING']] as const) {
      await db.leaveRequest.create({ data: { organizationId, userId: people.get('Principal')!, leaveTypeId: typeId,
        startDate: date, endDate: date, chargedQuantity: 1, status } });
    }
  });
  afterAll(async () => {
    if (!organizationId) return;
    const organizations = [organizationId, foreignOrgId].filter(Boolean);
    await db.auditEvent.deleteMany({ where: { organizationId: { in: organizations } } });
    await db.leaveRequest.deleteMany({ where: { organizationId: { in: organizations } } });
    await db.leaveType.deleteMany({ where: { organizationId: { in: organizations } } });
    await db.user.updateMany({ where: { organizationId: { in: organizations } }, data: { primaryTeamId: null, managerId: null } });
    await db.team.deleteMany({ where: { organizationId: { in: organizations } } });
    await db.user.deleteMany({ where: { organizationId: { in: organizations } } });
    await db.organization.deleteMany({ where: { id: { in: organizations } } });
  });

  it('refuse un acteur limité au calendrier personnel sans journaliser un succès', async () => {
    await expect(compareTeamExcel(ownActor, sheetFor(['Principal']), mapping)).rejects.toMatchObject({ status: 403 });
    expect(await db.auditEvent.count({ where: { organizationId, actorId: ownActor.id } })).toBe(0);
  });

  it('limite l’équipe aux rattachements actifs, rapports directs et utilisateurs actifs', async () => {
    const result = await compareTeamExcel(teamActor, sheetFor([...people.keys()]), mapping);
    expect(result.people).toBe(3);
    expect(result.tempoOnly).toBe(6);
    expect([...new Set(result.differences.map((row) => row.name))].sort()).toEqual(['Direct Synthétique', 'Principal Synthétique', 'Secondaire Synthétique']);
    expect(result.issues.map((issue) => issue.person).sort()).toEqual(['Autre', 'Désactivé', 'Expiré', 'Futur', 'Étranger']);
    expect(JSON.stringify(result)).not.toContain('MOTIF_PRIVE_TEST');
    expect(JSON.stringify(result)).not.toContain('RELAIS_PRIVE_TEST');
  });

  it('maintient la frontière d’organisation même pour le superadministrateur', async () => {
    const result = await compareTeamExcel(superActor, sheetFor(['Principal', 'Secondaire', 'Autre', 'Étranger', 'Désactivé']), mapping);
    expect(result.people).toBe(3);
    expect(result.issues.map((issue) => issue.person).sort()).toEqual(['Désactivé', 'Étranger']);
    expect(result.differences.some((row) => row.name === 'Étranger Synthétique')).toBe(false);
  });

  it('compare les absences approuvées, annulations et raccourcissements en attente, sans les brouillons à pré-valider', async () => {
    const result = await compareTeamExcel(teamActor, sheetFor(['Principal'], ['ABS', 'ABS', 'ABS', '']), mapping);
    expect(result).toMatchObject({ people: 1, matchingHalves: 6, excelOnly: 0, tempoOnly: 0, differences: [] });
  });

  it('relit un rattachement secondaire retiré avant la comparaison', async () => {
    await db.teamMembership.update({ where: { id: currentMemberId }, data: { endDate: new Date('2030-01-06T23:59:59Z') } });
    try {
      const result = await compareTeamExcel(teamActor, sheetFor(['Secondaire']), mapping);
      expect(result.people).toBe(0);
      expect(result.issues).toHaveLength(1);
    } finally {
      await db.teamMembership.update({ where: { id: currentMemberId }, data: { endDate: new Date('2030-01-11T23:59:59Z') } });
    }
  });

  it('conserve les demandes et écrit seulement un audit agrégé sans données importées', async () => {
    const select = { id: true, status: true, version: true, chargedQuantity: true, updatedAt: true } as const;
    const before = await db.leaveRequest.findMany({ where: { organizationId }, orderBy: { id: 'asc' }, select });
    const result = await compareTeamExcel(teamActor, sheetFor(['Principal'], ['ABS']), mapping);
    expect(await db.leaveRequest.findMany({ where: { organizationId }, orderBy: { id: 'asc' }, select })).toEqual(before);
    expect(await db.emailOutbox.count({ where: { organizationId } })).toBe(0);
    expect(await db.notification.count({ where: { user: { organizationId } } })).toBe(0);
    const event = await db.auditEvent.findFirstOrThrow({ where: { organizationId, actorId: teamActor.id }, orderBy: { createdAt: 'desc' } });
    expect(event.data).toEqual({ from: mapping.from, to: mapping.to, format: 'grid', people: 1, differences: result.differences.length, issues: 0 });
    expect(JSON.stringify(event.data)).not.toContain('Principal');
  });
});
