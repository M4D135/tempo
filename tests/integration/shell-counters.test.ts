// Constat U10 : compteurs de la coquille relus sans recharger la page.
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { User } from '@/generated/prisma/client';
import { db } from '@/server/db';
import { getShellCounters } from '@/server/services/shell-counters';

const RUN = `shell-counters-${Date.now()}`;

describe.skipIf(!process.env.DATABASE_URL)('compteurs de la coquille', () => {
  let organizationId = ''; let me: User; let other: User;
  beforeAll(async () => {
    organizationId = (await db.organization.create({ data: { name: RUN, slug: RUN } })).id;
    me = await db.user.create({ data: { organizationId, email: `${RUN}-moi@test.local`, firstName: 'Moi', lastName: 'Test' } });
    other = await db.user.create({ data: { organizationId, email: `${RUN}-autre@test.local`, firstName: 'Autre', lastName: 'Test' } });
  });
  afterAll(async () => {
    if (!organizationId) return;
    await db.notification.deleteMany({ where: { user: { organizationId } } });
    await db.message.deleteMany({ where: { organizationId } });
    await db.user.deleteMany({ where: { organizationId } });
    await db.organization.delete({ where: { id: organizationId } });
  });

  it('suit les nouvelles notifications et messages non lus', async () => {
    const before = await getShellCounters(me);
    await db.notification.createMany({ data: [1, 2, 3].map((index) => ({ userId: me.id, type: 'test', title: `Note ${index}`, sourceKey: `${RUN}-${index}` })) });
    await db.message.create({ data: { organizationId, senderId: other.id, recipientId: me.id, subject: '', body: 'Bonjour', sentAt: new Date() } });
    const after = await getShellCounters(me);
    expect(after.unreadNotifications - before.unreadNotifications).toBe(3);
    expect(after.unreadMessages - before.unreadMessages).toBe(1);
  });

  it('la coquille relit ses pastilles et affiche les messages sur bureau', () => {
    const shell = readFileSync('src/components/app-shell.tsx', 'utf8');
    expect(shell).toContain("fetch('/api/v1/me/counters'");
    expect(shell).toContain('3 * 60_000');
    expect(shell).toMatch(/label: 'Messagerie'[^}]*badge: unreadMessages/);
  });
});
