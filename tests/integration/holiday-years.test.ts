// Constat L4 : une année absente du calendrier de fériés ne doit plus compter
// ses fériés comme travaillés en silence.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { User } from '@/generated/prisma/client';
import { db } from '@/server/db';
import { frenchHolidays } from '@/server/domain/french-holidays';
import { simulateRequest } from '@/server/services/leave-requests';
import { notifyMissingHolidayYears } from '@/server/services/reminders';

const RUN = `holiday-years-${Date.now()}`;

describe.skipIf(!process.env.DATABASE_URL)('année de fériés manquante', () => {
  let organizationId = '';
  let calendarId = '';
  let leaveTypeId = '';
  let user: User;
  let manager: User;

  beforeAll(async () => {
    organizationId = (await db.organization.create({ data: { name: RUN, slug: RUN } })).id;
    calendarId = (await db.holidayCalendar.create({ data: { organizationId, name: 'France', holidays: { create: [2026, 2027].flatMap((year) => frenchHolidays(year)) } } })).id;
    const [personRole, holidaysRole] = await Promise.all([
      db.aclRole.create({ data: { organizationId, name: 'Personne', permissions: ['request.create.self'] } }),
      db.aclRole.create({ data: { organizationId, name: 'Fériés', permissions: ['holiday.manage'] } }),
    ]);
    user = await db.user.create({ data: { organizationId, email: `${RUN}-user@test.local`, firstName: 'Léa', lastName: 'Exemple' } });
    manager = await db.user.create({ data: { organizationId, email: `${RUN}-admin@test.local`, firstName: 'Ada', lastName: 'Fériés' } });
    await db.userAclRole.createMany({ data: [{ userId: user.id, roleId: personRole.id }, { userId: manager.id, roleId: holidaysRole.id }] });
    leaveTypeId = (await db.leaveType.create({ data: { organizationId, code: 'SYN', label: 'Absence synthétique', requiresBalance: false } })).id;
  });
  afterAll(async () => {
    if (!organizationId) return;
    await db.notification.deleteMany({ where: { user: { organizationId } } });
    await db.leaveType.deleteMany({ where: { organizationId } });
    await db.userAclRole.deleteMany({ where: { user: { organizationId } } });
    await db.user.deleteMany({ where: { organizationId } });
    await db.aclRole.deleteMany({ where: { organizationId } });
    await db.holidayCalendar.deleteMany({ where: { organizationId } });
    await db.organization.delete({ where: { id: organizationId } });
  });

  const week = { leaveTypeId: '', startDate: '2028-05-01', endDate: '2028-05-05', startPart: 'FULL' as const, endPart: 'FULL' as const };

  it('refuse de calculer une absence de 2028 tant que ses fériés ne sont pas générés, puis compte le 1er mai', async () => {
    await expect(simulateRequest(user, { ...week, leaveTypeId })).rejects.toMatchObject({ code: 'holiday_year_missing', status: 409, message: expect.stringContaining('2028') });
    await db.holiday.createMany({ data: frenchHolidays(2028).map((holiday) => ({ ...holiday, holidayCalendarId: calendarId })) });
    expect((await simulateRequest(user, { ...week, leaveTypeId })).duration.chargedDays).toBe(4);
  });

  it('prévient les gestionnaires des fériés à partir du 1er octobre, une seule fois', async () => {
    expect((await notifyMissingHolidayYears(organizationId, new Date('2028-09-30T10:00:00Z'))).sent).toBe(0);
    expect((await notifyMissingHolidayYears(organizationId, new Date('2028-10-01T10:00:00Z'))).sent).toBe(1);
    expect((await notifyMissingHolidayYears(organizationId, new Date('2028-10-02T10:00:00Z'))).sent).toBe(0);
    const notes = await db.notification.findMany({ where: { user: { organizationId }, type: 'holiday_year_missing' } });
    expect(notes).toEqual([expect.objectContaining({ userId: manager.id, title: 'Jours fériés 2029 à générer', actionUrl: '/admin/feries' })]);
  });
});
