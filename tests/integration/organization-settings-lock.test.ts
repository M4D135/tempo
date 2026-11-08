// Rapport G §12 : Organization.settings avait quatre écrivains en
// lecture-fusion-écriture sans verrou (période CP, SSO, célébrations, bandeau
// partagé du message du jour). Deux enregistrements simultanés de clés
// différentes : le dernier effaçait la clé de l'autre. Chaque écrivain prend
// désormais le verrou de la ligne Organization dans sa transaction, puis relit
// la valeur fraîche avant de la fusionner.
//
// Le test rend l'entrelacement déterministe : une transaction témoin verrouille
// la ligne, les écrivains partent tous et se mettent en attente, puis le
// témoin relâche. Sur l'ancien code, chacun avait déjà lu l'ancienne valeur :
// au mieux une clé sur quatre survivait.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { User } from '@/generated/prisma/client';
import { db } from '@/server/db';

const auth = vi.hoisted(() => ({ requireUser: vi.fn() }));
vi.mock('@/server/auth', async (original) => ({ ...(await original<typeof import('@/server/auth')>()), requireUser: auth.requireUser }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

const RUN = `settings-lock-${Date.now()}`;

async function waitForLockWaiters(expected: number) {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const [{ waiting }] = await db.$queryRaw<Array<{ waiting: number }>>`
      SELECT count(*)::int AS waiting FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock'`;
    if (waiting >= expected) return;
    if (Date.now() > deadline) throw new Error(`Seulement ${waiting} écrivain(s) en attente du verrou sur ${expected}.`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

describe.skipIf(!process.env.DATABASE_URL)('Organization.settings : écrivains sous verrou d’organisation (G §12)', () => {
  let organizationId = '';
  let admin: User;

  beforeAll(async () => {
    organizationId = (await db.organization.create({
      data: { name: RUN, slug: RUN, dailyMessagesEnabled: true, settings: { productName: 'Témoin conservé' } },
    })).id;
    const role = await db.aclRole.create({
      data: { organizationId, name: 'Administration', permissions: ['user.manage', 'leaveperiod.manage', 'daily-message.manage.all'] },
    });
    admin = await db.user.create({ data: { organizationId, email: `${RUN}-admin@test.local`, firstName: 'Ada', lastName: 'Admin' } });
    await db.userAclRole.create({ data: { userId: admin.id, roleId: role.id } });
  });

  afterAll(async () => {
    if (!organizationId) return;
    await db.dailyMessageConfig.deleteMany({ where: { organizationId } });
    await db.auditEvent.deleteMany({ where: { organizationId } });
    await db.userAclRole.deleteMany({ where: { user: { organizationId } } });
    await db.user.deleteMany({ where: { organizationId } });
    await db.aclRole.deleteMany({ where: { organizationId } });
    await db.organization.delete({ where: { id: organizationId } });
  });

  it('les enregistrements simultanés de clés différentes ne s’écrasent plus', async () => {
    const { setCelebrationSettings } = await import('@/server/services/celebrations');
    const { setSsoSettings } = await import('@/server/services/sso-settings');
    const { saveSharedDailyMessageConfig } = await import('@/server/services/daily-messages');
    const { updateLeavePeriodAction } = await import('@/app/(app)/admin/periode-conges/actions');
    const { setLegalText } = await import('@/server/services/legal-texts');
    auth.requireUser.mockResolvedValue(admin);

    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let markLocked!: () => void;
    const locked = new Promise<void>((resolve) => { markLocked = resolve; });
    const witness = db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Organization" WHERE id = ${organizationId} FOR UPDATE`;
      markLocked();
      await gate;
    }, { timeout: 30_000 });
    await locked;

    const period = new FormData();
    period.set('startMonth', '1'); period.set('startDay', '1'); period.set('inactivityProjectionMonths', '5');
    const writes = Promise.allSettled([
      setCelebrationSettings(admin, { birthdayEmoji: '🎉', seasonsEnabled: false }),
      setSsoSettings(admin, { enabled: false, issuer: '', clientId: 'tempo-client', scopes: 'openid email' }),
      updateLeavePeriodAction({}, period),
      saveSharedDailyMessageConfig(admin, { mode: 'DAILY_RANDOM', label: 'Bandeau commun' }),
      // Constat R3 : cinquième écrivain, sous le même verrou.
      setLegalText(admin, 'privacy', 'Information des personnes'),
    ]);
    try {
      await waitForLockWaiters(5);
    } finally {
      release();
      await witness;
    }
    const results = await writes;
    expect(results.map((result) => result.status)).toEqual(['fulfilled', 'fulfilled', 'fulfilled', 'fulfilled', 'fulfilled']);
    expect(results[2]).toEqual({ status: 'fulfilled', value: { ok: true } });

    const { settings } = await db.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { settings: true } });
    expect(settings).toMatchObject({
      productName: 'Témoin conservé',
      celebrations: { birthdayEmoji: '🎉', seasonsEnabled: false },
      sso: { enabled: false, clientId: 'tempo-client', scopes: 'openid email' },
      leavePeriod: { startMonth: 1, startDay: 1 },
      inactivityProjectionMonths: 5,
      dailyMessageShared: { mode: 'DAILY_RANDOM', label: 'Bandeau commun' },
      legalTexts: { privacy: { body: 'Information des personnes' } },
    });
    const actions = (await db.auditEvent.findMany({ where: { organizationId }, select: { action: true } })).map((event) => event.action).sort();
    expect(actions).toEqual(['celebrations.update', 'daily_message_config.shared_update', 'legal_text.update', 'period.update', 'sso.update']);
  }, 30_000);
});
