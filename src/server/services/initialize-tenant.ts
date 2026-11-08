import type { Prisma } from '@/generated/prisma/client';
import { frenchHolidays } from '@/server/domain/french-holidays';
import { defaultPermissionsForRole, SYSTEM_ROLES } from '@/server/acl/profiles';
import { DEFAULT_LEAVE_TYPES, FULL_TIME_SCHEDULE_DAYS, defaultLeavePolicy, DEFAULT_DAILY_MESSAGES } from '@/server/domain/tenant-template';

/** Gabarit officiel commun au bootstrap et à la maintenance. Aucun compte,
 * aucun solde ni programme de recharge implicite n'est créé ici. */
export async function initializeTenantConfiguration(tx: Prisma.TransactionClient, organizationId: string, year: number) {
  const org = { id: organizationId };
  await tx.dailyMessage.createMany({
    data: DEFAULT_DAILY_MESSAGES.map((message) => ({
      ...message,
      organizationId: org.id,
    })),
  });

  const calendar = await tx.holidayCalendar.create({
    data: {
      organizationId: org.id,
      name: 'France métropolitaine',
      countryCode: 'FR',
      zone: 'metropole',
      holidays: {
        create: [year, year + 1].flatMap((y) =>
          frenchHolidays(y).map((holiday) => ({
            ...holiday,
            source: 'OFFICIAL_FR' as const,
          }))),
      },
    },
  });
  const site = await tx.site.create({
    data: { organizationId: org.id, name: 'Principal', holidayCalendarId: calendar.id },
  });
  const schedule = await tx.workSchedule.create({
    data: {
      organizationId: org.id,
      name: 'Temps plein (lun–ven)',
      days: {
        create: FULL_TIME_SCHEDULE_DAYS,
      },
    },
  });

  for (const t of DEFAULT_LEAVE_TYPES) {
    const created = await tx.leaveType.create({ data: { ...t, organizationId: org.id } });
    await tx.leavePolicy.create({
      data: {
        leaveTypeId: created.id,
        ...defaultLeavePolicy(t),
      },
    });
  }

  return { siteId: site.id, workScheduleId: schedule.id };
}

export async function initializeTenantAdminRoles(tx: Prisma.TransactionClient, organizationId: string, adminId: string) {
  const org = { id: organizationId }, admin = { id: adminId };
  for (const profile of SYSTEM_ROLES) {
    const role = await tx.aclRole.create({ data: {
      organizationId: org.id, name: profile.name, description: profile.description,
      icon: profile.icon, color: profile.color,
      permissions: defaultPermissionsForRole(profile.legacyRole) as string[],
      kind: profile.kind, level: profile.level, isSystem: true,
      sortOrder: ['ADMIN', 'MANAGER', 'EMPLOYEE', 'AUDITOR'].indexOf(profile.legacyRole) * 100,
    } });
    if (profile.legacyRole === 'ADMIN' || profile.legacyRole === 'EMPLOYEE') {
      await tx.userAclRole.create({ data: { userId: admin.id, roleId: role.id } });
    }
  }
}
