import { getTeamRestPlanning } from '@/server/services/rest-planning';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { User } from '@/generated/prisma/client';
import { db } from '@/server/db';
import { getFeatureConfiguration, updateFeatureConfiguration, type FeatureChanges } from '@/server/services/feature-configuration';
import { createTeamEvent, deleteTeamEvent, listVisibleTeamEventOccurrences, updateTeamEvent } from '@/server/services/team-events';
import { ensureSubscription, resolveSubscription } from '@/server/services/calendar-subscription';
import { computeProjections } from '@/server/services/projection';
import { listCalendarBirthdays } from '@/server/services/birthdays';
import { listSchoolHolidayPeriodsInWindow } from '@/server/services/school-holidays';
import { addDays, todayISO } from '@/lib/dates';

describe.skipIf(!process.env.DATABASE_URL)('fonctionnalités : calendriers et projections sur PostgreSQL', () => {
  let organizationId = '';
  let teamId = '';
  let otherTeamId = '';
  let admin: User;
  let colleague: User;
  let eventTypeId = '';
  const day = addDays(todayISO(), 10);
  beforeEach(async () => {
    const run = `features-workflow-${randomUUID()}`;
    organizationId = (await db.organization.create({ data: { name: 'Entreprise synthétique', slug: run, schoolHolidaysZone: 'A' } })).id;
    admin = await db.user.create({ data: { organizationId, firstName: 'Admin', lastName: 'Synthétique', email: `${run}@example.invalid`, isSuperAdmin: true } });
    teamId = (await db.team.create({ data: { organizationId, name: 'Bureau', managerId: admin.id } })).id;
    otherTeamId = (await db.team.create({ data: { organizationId, name: 'Atelier', managerId: admin.id } })).id;
    admin = await db.user.update({ where: { id: admin.id }, data: { primaryTeamId: teamId, birthdayVisible: true, birthDate: '1990-09-09' } });
    colleague = await db.user.create({ data: { organizationId, primaryTeamId: otherTeamId, firstName: 'Collègue', lastName: 'Synthétique', email: `${run}-colleague@example.invalid` } });
    eventTypeId = (await db.teamEventType.create({ data: { organizationId, label: 'Réunion synthétique' } })).id;
  });
  afterEach(async () => {
    if (!organizationId) return;
    await db.calendarSubscription.deleteMany({ where: { organizationId } });
    await db.teamEvent.deleteMany({ where: { organizationId } });
    await db.teamEventType.deleteMany({ where: { organizationId } });
    await db.auditEvent.deleteMany({ where: { organizationId } });
    await db.user.updateMany({ where: { organizationId }, data: { primaryTeamId: null } });
    await db.team.deleteMany({ where: { organizationId } });
    await db.user.deleteMany({ where: { organizationId } });
    await db.organization.delete({ where: { id: organizationId } });
    organizationId = '';
  });
  async function configure(changes: FeatureChanges, team?: string) {
    const current = await getFeatureConfiguration(admin, { teamId: team });
    return updateFeatureConfiguration(admin, { teamId: team, expectedVersion: current.version, expectedOrganizationVersion: current.organizationVersion, changes });
  }
  const eventInput = () => ({ teamId, eventTypeId, title: 'Réunion de relève', startDate: day, endDate: day, startPart: 'FULL' as const, endPart: 'FULL' as const, recurrence: 'NONE' as const, recurrenceInterval: 1 });

  it('suspend un abonnement existant puis reprend le même lien, sans le révoquer', async () => {
    const { token, subscription } = await ensureSubscription(admin);
    expect(await resolveSubscription(token)).toMatchObject({ userId: admin.id });
    await configure({ calendar_subscriptions: false });
    expect(await resolveSubscription(token)).toBeNull();
    await expect(ensureSubscription(admin)).rejects.toMatchObject({ code: 'feature_disabled' });
    expect((await db.calendarSubscription.findUniqueOrThrow({ where: { id: subscription.id } })).revokedAt).toBeNull();
    await configure({ calendar_subscriptions: true });
    expect(await resolveSubscription(token)).toMatchObject({ userId: admin.id });
  });

  it('masque les événements arrêtés et refuse leur création ou déplacement, tout en permettant leur suppression', async () => {
    const event = await createTeamEvent(admin, eventInput());
    const past = addDays(todayISO(), -3);
    const historical = await createTeamEvent(admin, { ...eventInput(), startDate: past, endDate: past });
    expect(await listVisibleTeamEventOccurrences(admin, { start: day, end: day, teamIds: [teamId] })).toHaveLength(1);
    await configure({ team_events: false }, teamId);
    expect(await listVisibleTeamEventOccurrences(admin, { start: day, end: day, teamIds: [teamId] })).toEqual([]);
    expect((await listVisibleTeamEventOccurrences(admin, { start: past, end: past, teamIds: [teamId] })).map((row) => row.event.id)).toEqual([historical.id]);
    await expect(createTeamEvent(admin, eventInput())).rejects.toMatchObject({ code: 'feature_disabled' });
    await expect(updateTeamEvent(admin, event.id, { ...eventInput(), teamId: otherTeamId })).rejects.toMatchObject({ code: 'feature_disabled' });
    expect(await db.teamEvent.count({ where: { organizationId } })).toBe(2);
    await deleteTeamEvent(admin, event.id);
    expect(await db.teamEvent.count({ where: { organizationId } })).toBe(1);
  });

  it('filtre les projections selon l’équipe réelle de chaque personne', async () => {
    expect(await computeProjections(organizationId, [admin.id, colleague.id])).toHaveLength(2);
    await configure({ balance_projection: false }, teamId);
    expect((await computeProjections(organizationId, [admin.id, colleague.id])).map((row) => row.userId)).toEqual([colleague.id]);
    expect((await getTeamRestPlanning({ viewerId: admin.id, organizationId, primaryTeamId: teamId, organizationWide: true }, todayISO())).map((row) => row.id)).toEqual([colleague.id]);
    await db.user.update({ where: { id: admin.id }, data: { primaryTeamId: otherTeamId } });
    expect(await computeProjections(organizationId, [admin.id, colleague.id])).toHaveLength(2);
  });

  it('retire les anniversaires et vacances sans effacer les préférences ou la zone', async () => {
    expect(await listCalendarBirthdays({ organizationId, userIds: [admin.id], month: '2030-09' })).toHaveLength(1);
    await configure({ birthdays: false, school_holidays: false });
    expect(await listCalendarBirthdays({ organizationId, userIds: [admin.id], month: '2030-09' })).toEqual([]);
    expect(await listSchoolHolidayPeriodsInWindow(organizationId, { start: '2030-01-01', end: '2030-12-31' })).toEqual([]);
    expect((await db.user.findUniqueOrThrow({ where: { id: admin.id } })).birthdayVisible).toBe(true);
    expect((await db.organization.findUniqueOrThrow({ where: { id: organizationId } })).schoolHolidaysZone).toBe('A');
  });
});
