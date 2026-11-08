// Constat U7 : une conversation non lue reste listée même si elle est plus
// ancienne que les 200 derniers messages de la personne.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { User } from '@/generated/prisma/client';
import { db } from '@/server/db';
import { getConversations } from '@/server/services/messages';

const RUN = `inbox-${Date.now()}`;

describe.skipIf(!process.env.DATABASE_URL)('boîte de réception', () => {
  let organizationId = ''; let me: User; let busy: User; let quiet: User;
  beforeAll(async () => {
    organizationId = (await db.organization.create({ data: { name: RUN, slug: RUN } })).id;
    const person = (key: string) => db.user.create({ data: { organizationId, email: `${RUN}-${key}@test.local`, firstName: key, lastName: 'Synthétique' } });
    [me, busy, quiet] = [await person('moi'), await person('bavard'), await person('discret')];
    await db.message.create({ data: { organizationId, senderId: quiet.id, recipientId: me.id, subject: 'Ancien', body: 'Message non lu ancien', sentAt: new Date('2026-01-01T08:00:00Z') } });
    await db.message.createMany({ data: Array.from({ length: 201 }, (_, index) => ({ organizationId, senderId: index % 2 ? me.id : busy.id, recipientId: index % 2 ? busy.id : me.id,
      subject: '', body: `Récent ${index}`, sentAt: new Date(Date.UTC(2026, 8, 1, 8, index)), readAt: new Date() })) });
  });
  afterAll(async () => {
    if (!organizationId) return;
    await db.message.deleteMany({ where: { organizationId } });
    await db.user.deleteMany({ where: { organizationId } });
    await db.organization.delete({ where: { id: organizationId } });
  });

  it('liste chaque correspondant avec son dernier message et ses non-lus', async () => {
    const conversations = await getConversations(me);
    expect(conversations.map((row) => row.otherUserId)).toEqual([busy.id, quiet.id]);
    expect(conversations[0]).toMatchObject({ unread: 0, lastMessage: expect.objectContaining({ body: 'Récent 200' }) });
    expect(conversations[1]).toMatchObject({ unread: 1, otherName: 'discret Synthétique', lastMessage: expect.objectContaining({ body: 'Message non lu ancien' }) });
  });
});
