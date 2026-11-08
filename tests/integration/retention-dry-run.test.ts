import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { db } from '@/server/db';
import { runRetentionPurge } from '@/server/services/retention';

describe.skipIf(!process.env.DATABASE_URL)('rétention simulée (PostgreSQL réel)', () => {
  let organizationId: string;
  let userId: string;
  beforeEach(async () => {
    const suffix = randomUUID();
    const organization = await db.organization.create({ data: { name: 'Rétention synthétique', slug: `retention-${suffix}` } });
    organizationId = organization.id;
    const user = await db.user.create({ data: {
      organizationId, email: `retention-${suffix}@example.test`, firstName: 'Test', lastName: 'Rétention',
    } });
    userId = user.id;
    await db.notification.create({ data: {
      userId, type: 'synthetic', title: 'Notification synthétique expirée', createdAt: new Date('2020-01-01T00:00:00Z'),
    } });
  });
  afterEach(async () => {
    if (!organizationId) return;
    await db.notification.deleteMany({ where: { userId } });
    await db.retentionPolicy.deleteMany({ where: { organizationId } });
    await db.auditEvent.deleteMany({ where: { organizationId } });
    await db.user.deleteMany({ where: { organizationId } });
    await db.organization.delete({ where: { id: organizationId } });
  });

  it('annonce les lignes périmées sans les supprimer ni créer une policy ou un audit', async () => {
    const result = await runRetentionPurge(organizationId, { dryRun: true, now: new Date('2026-09-05T00:00:00Z') });
    expect(result).toMatchObject({ dryRun: true, purged: { notifications: 1 } });
    expect(await db.notification.count({ where: { userId } })).toBe(1);
    expect(await db.retentionPolicy.count({ where: { organizationId } })).toBe(0);
    expect(await db.auditEvent.count({ where: { organizationId } })).toBe(0);
  });

  it('conserve la purge réelle et sa trace lorsque dryRun n’est pas activé', async () => {
    const result = await runRetentionPurge(organizationId, { now: new Date('2026-09-05T00:00:00Z') });
    expect(result).toMatchObject({ dryRun: false, purged: { notifications: 1 } });
    expect(await db.notification.count({ where: { userId } })).toBe(0);
    expect(await db.retentionPolicy.count({ where: { organizationId } })).toBe(1);
    expect(await db.auditEvent.count({ where: { organizationId, action: 'retention.purge' } })).toBe(1);
  });
});
