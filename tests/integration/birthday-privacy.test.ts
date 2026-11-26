import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db } from '@/server/db';
import { listCalendarBirthdays } from '@/server/services/birthdays';
import { createTemplateTenant, deleteTemplateTenant } from '../helpers/template-tenant';

const RUN = `birthday-${Date.now()}`;
const hasDb = !!process.env.DATABASE_URL;

describe.skipIf(!hasDb)('confidentialité des anniversaires (DB réelle)', () => {
  let organizationId = '';
  const createdIds: string[] = [];

  beforeAll(async () => {
    // Organisation jetable du gabarit officiel : sans seed, la base peut n'en contenir aucune.
    organizationId = await createTemplateTenant(2030);
    const created = await Promise.all([
      db.user.create({
        data: {
          organizationId,
          email: `${RUN}-visible@test.local`,
          firstName: 'Visible',
          lastName: 'Anniversaire',
          birthDate: '1988-08-14',
          birthdayVisible: true,
        },
      }),
      db.user.create({
        data: {
          organizationId,
          email: `${RUN}-masque@test.local`,
          firstName: 'Masqué',
          lastName: 'Anniversaire',
          birthDate: '1991-08-15',
          birthdayVisible: false,
        },
      }),
    ]);
    createdIds.push(...created.map((user) => user.id));
  });

  afterAll(async () => {
    if (organizationId) await deleteTemplateTenant(organizationId); // utilisateurs créés compris
  });

  it('exclut tout opt-out et ne projette jamais la date de naissance complète', async () => {
    const events = await listCalendarBirthdays({
      organizationId,
      userIds: createdIds,
      month: '2030-08',
    });

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      firstName: 'Visible',
      date: '2030-08-14',
    });
    expect(events[0]).not.toHaveProperty('birthDate');
    expect(events[0]).not.toHaveProperty('birthdayVisible');
    expect(JSON.stringify(events)).not.toContain('1988');
    expect(JSON.stringify(events)).not.toContain('1991');
    expect(JSON.stringify(events)).not.toContain('Masqué');
  });
});
