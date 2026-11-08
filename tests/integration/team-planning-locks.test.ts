// Constat G1 : génération, simulation et publication calculent hors verrou ;
// le verrou d'équipe ne sert qu'à vérifier les entrées et écrire. Les
// suggestions ne prennent aucun verrou.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { User } from '@/generated/prisma/client';
import { db } from '@/server/db';
import { addDays, isoWeekday, todayISO } from '@/lib/dates';
import { defaultTeamPlanningSettings } from '@/server/domain/team-planning';

const events = vi.hoisted(() => [] as string[]);
vi.mock('@/server/services/team-operations-lock', async (original) => {
  const actual = await original<typeof import('@/server/services/team-operations-lock')>();
  return { ...actual, lockTeamOperations: async (...args: Parameters<typeof actual.lockTeamOperations>) => { events.push('lock'); return actual.lockTeamOperations(...args); } };
});
vi.mock('@/server/domain/team-planning', async (original) => {
  const actual = await original<typeof import('@/server/domain/team-planning')>();
  return { ...actual,
    generateTeamPlanning: (...args: Parameters<typeof actual.generateTeamPlanning>) => { events.push('compute'); return actual.generateTeamPlanning(...args); },
    simulateTeamPlanning: (...args: Parameters<typeof actual.simulateTeamPlanning>) => { events.push('compute'); return actual.simulateTeamPlanning(...args); } };
});
const planning = await import('@/server/services/team-planning');

describe.skipIf(!process.env.DATABASE_URL)('planning : calcul hors verrou', () => {
  let org = ''; let team = ''; let manager: User;
  const future = addDays(todayISO(), 20);
  const start = addDays(future, (8 - isoWeekday(future)) % 7);
  const end = addDays(start, 1);

  beforeAll(async () => {
    const suffix = `planning-locks-${randomUUID()}`;
    org = (await db.organization.create({ data: { name: suffix, slug: suffix } })).id;
    manager = await db.user.create({ data: { organizationId: org, email: `${suffix}-manager@test.local`, firstName: 'Responsable', lastName: 'Synthétique', role: 'ADMIN' } });
    team = (await db.team.create({ data: { organizationId: org, name: 'Équipe de test', managerId: manager.id } })).id;
    await db.user.create({ data: { organizationId: org, email: `${suffix}-owner@test.local`, firstName: 'Membre', lastName: 'Synthétique', primaryTeamId: team } });
    await planning.saveTeamPlanningConfig(manager, team, 0, start, defaultTeamPlanningSettings(start));
  });
  beforeEach(() => { events.length = 0; });
  afterAll(async () => {
    if (!org) return;
    const where = { organizationId: org };
    await db.notification.deleteMany({ where: { user: where } }); await db.auditEvent.deleteMany({ where });
    await db.teamPlanningDraft.deleteMany({ where }); await db.teamPlanningConfig.deleteMany({ where });
    await db.user.updateMany({ where, data: { primaryTeamId: null } }); await db.team.deleteMany({ where });
    await db.user.deleteMany({ where }); await db.organization.delete({ where: { id: org } });
  });

  it('calcule avant de verrouiller, sans recalcul sous verrou, puis publie', async () => {
    const created = await planning.generateTeamPlanningDraft(manager, team, { startDate: start, endDate: end, configVersion: 1 });
    expect(events).toEqual(['compute', 'lock']);
    events.length = 0;
    const simulation = await planning.simulateTeamPlanningDraft(manager, created.id, created.version);
    expect(events[0]).toBe('compute');
    expect(events.slice(events.indexOf('lock'))).not.toContain('compute');
    events.length = 0;
    await planning.publishTeamPlanningDraft(manager, created.id, created.version, simulation.hash);
    expect(events[0]).toBe('compute');
    expect(events.slice(events.indexOf('lock'))).not.toContain('compute');
    expect(await db.teamPlanningDraft.findUniqueOrThrow({ where: { id: created.id } })).toMatchObject({ status: 'PUBLISHED' });
  });

  it('ne verrouille rien pour chercher des remplaçants', async () => {
    const created = await planning.generateTeamPlanningDraft(manager, team, { startDate: addDays(start, 14), endDate: addDays(end, 14), configVersion: 1 });
    const shift = await db.teamShift.findFirstOrThrow({ where: { draftId: created.id } });
    events.length = 0;
    await planning.getTeamPlanningDraftReplacementSuggestions(manager, created.id, created.version, shift.id);
    expect(events).not.toContain('lock');
  });
});
