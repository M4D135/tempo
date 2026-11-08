// Module serveur (accès DB) — ne pas importer depuis un Client Component.
import { Prisma } from '@/generated/prisma/client';
import { db } from '@/server/db';
import { audit } from './audit';
import { notify } from './notify';
import { DomainError, notFound, forbidden } from './errors';
import type { SafeUser as User } from '@/server/auth';
import { checkPermission } from '@/server/acl/engine';
import { getFeatureState, requireFeatureEnabled, setLegacyFeatureEnabled } from './feature-configuration';
import { withSerializable } from './transactions';

function domainError(msg: string) {
  return new DomainError('validation_error', msg, 422);
}

/** Le module messagerie est optionnel : chaque tenant décide de son activation. */
export async function getMessagingEnabled(organizationId: string): Promise<boolean> {
  return (await getFeatureState(organizationId)).enabled.messaging;
}

export async function setMessagingEnabled(
  actor: MessageActor & { isSuperAdmin?: boolean },
  enabled: boolean,
): Promise<void> {
  await setLegacyFeatureEnabled(actor, 'messaging', enabled);
}

export interface MessageInput {
  recipientId?: string | null;
  subject: string;
  body: string;
}

export async function sendMessage(sender: User, input: MessageInput) {
  if (!input.body.trim()) throw domainError('Le message ne peut pas être vide.');
  if (!input.recipientId) throw domainError('Choisissez un destinataire.');
  return withSerializable(async (tx) => {
    await requireFeatureEnabled(tx, sender.organizationId, 'messaging');
    const active = await tx.user.findFirst({ where: { id: sender.id, organizationId: sender.organizationId, status: 'ACTIVE', deletedAt: null }, select: { id: true } });
    if (!active || !(await checkPermission(sender.id, 'message.send'))) throw forbidden('Vous ne pouvez pas envoyer de message.');
    const recipient = await tx.user.findFirst({
      where: { id: input.recipientId!, organizationId: sender.organizationId, status: 'ACTIVE', deletedAt: null }, select: { id: true },
    });
    if (!recipient) throw domainError('Ce destinataire est introuvable ou inactif.');
    const message = await tx.message.create({ data: {
      organizationId: sender.organizationId, senderId: sender.id, recipientId: recipient.id,
      subject: input.subject.trim().slice(0, 200), body: input.body.trim(), sentAt: new Date(),
    } });
    await notify({
      organizationId: sender.organizationId, userId: recipient.id, type: 'new_message', sourceKey: `message:${message.id}`,
      title: `Nouveau message de ${sender.displayName ?? sender.firstName}`,
      body: input.subject ? `${input.subject.slice(0, 200)} — ${input.body.slice(0, 100)}` : input.body.slice(0, 100), actionUrl: '/messagerie',
    }, tx);
    await audit({ organizationId: sender.organizationId, actorId: sender.id, action: 'message.send', subjectType: 'message', subjectId: message.id,
      data: { recipientId: recipient.id, hasSubject: !!input.subject } }, tx);
    return message;
  });
}

type MessageActor = Pick<User, 'id' | 'organizationId'>;

export async function markRead(messageId: string, actor: MessageActor) {
  const msg = await db.message.findFirst({
    where: {
      id: messageId,
      organizationId: actor.organizationId,
      recipientId: actor.id,
    },
  });
  if (!msg) throw notFound('Message');
  if (!msg.readAt) {
    await db.message.updateMany({
      where: {
        id: messageId,
        organizationId: actor.organizationId,
        recipientId: actor.id,
      },
      data: { readAt: new Date() },
    });
  }
}

export async function markAllRead(actor: MessageActor) {
  await db.message.updateMany({
    where: {
      organizationId: actor.organizationId,
      recipientId: actor.id,
      readAt: null,
    },
    data: { readAt: new Date() },
  });
}

export async function markConversationRead(actor: MessageActor, otherUserId: string) {
  await db.message.updateMany({
    where: {
      organizationId: actor.organizationId,
      senderId: otherUserId,
      sender: { organizationId: actor.organizationId },
      recipientId: actor.id,
      readAt: null,
    },
    data: { readAt: new Date() },
  });
}

export async function deleteMessage(messageId: string, actor: MessageActor) {
  const msg = await db.message.findFirst({
    where: {
      id: messageId,
      organizationId: actor.organizationId,
      OR: [{ senderId: actor.id }, { recipientId: actor.id }],
    },
  });
  if (!msg) throw notFound('Message');
  await db.message.deleteMany({
    where: {
      id: messageId,
      organizationId: actor.organizationId,
      OR: [{ senderId: actor.id }, { recipientId: actor.id }],
    },
  });
}

const counterpartSelect = {
  id: true, firstName: true, lastName: true, displayName: true,
  avatarEmoji: true, avatarColor: true, avatarImage: true,
  avatarZoom: true, avatarOffsetX: true, avatarOffsetY: true,
} as const;

/** Constat U7 : dernier message et non-lus de chaque correspondant calculés
 * par PostgreSQL, sans plafond de 200 messages qui faisait disparaître une
 * conversation non lue mais ancienne. */
export async function getConversations(actor: MessageActor) {
  const latest = await db.$queryRaw<Array<{ id: string }>>(Prisma.sql`
    SELECT id FROM (
      SELECT DISTINCT ON (other) other, id, "sentAt"
      FROM (
        SELECT CASE WHEN "senderId" = ${actor.id} THEN "recipientId" ELSE "senderId" END AS other, id, "sentAt"
        FROM "Message"
        WHERE "organizationId" = ${actor.organizationId} AND ("senderId" = ${actor.id} OR "recipientId" = ${actor.id})
      ) AS mine
      WHERE other IS NOT NULL
      ORDER BY other, "sentAt" DESC NULLS LAST, id DESC
    ) AS last
    ORDER BY "sentAt" DESC NULLS LAST, id DESC
    LIMIT 500`);
  const [messages, unread] = await Promise.all([
    latest.length ? db.message.findMany({
      where: { id: { in: latest.map((row) => row.id) }, organizationId: actor.organizationId },
      include: { sender: { select: counterpartSelect }, recipient: { select: counterpartSelect } },
    }) : [],
    db.message.groupBy({ by: ['senderId'], where: { organizationId: actor.organizationId, recipientId: actor.id, readAt: null }, _count: { _all: true } }),
  ]);
  const unreadBySender = new Map(unread.map((row) => [row.senderId, row._count._all]));
  const order = new Map(latest.map((row, index) => [row.id, index]));
  return messages.sort((a, b) => order.get(a.id)! - order.get(b.id)!).map((msg) => {
    const otherId = (msg.senderId === actor.id ? msg.recipientId : msg.senderId)!;
    const other = msg.senderId === actor.id ? msg.recipient : msg.sender;
    return {
      otherUserId: otherId,
      otherName: other?.displayName ?? (other?.firstName || other?.lastName ? `${other?.firstName} ${other?.lastName}`.trim() : 'Ancien utilisateur'),
      otherEmoji: other?.avatarEmoji ?? null,
      otherColor: other?.avatarColor ?? null,
      otherImageUrl: other?.avatarImage ? `/avatars/${other.id}` : null,
      otherZoom: other?.avatarZoom ?? 1,
      otherOffsetX: other?.avatarOffsetX ?? 0,
      otherOffsetY: other?.avatarOffsetY ?? 0,
      lastMessage: msg,
      unread: unreadBySender.get(otherId) ?? 0,
    };
  });
}

export async function getMessagesWith(actor: MessageActor, otherUserId: string) {
  return db.message.findMany({
    where: {
      organizationId: actor.organizationId,
      OR: [
        { senderId: actor.id, recipientId: otherUserId },
        { senderId: otherUserId, recipientId: actor.id },
      ],
    },
    orderBy: { sentAt: 'asc' },
    include: {
      sender: { select: {
        id: true, firstName: true, lastName: true, displayName: true,
        avatarEmoji: true, avatarColor: true, avatarImage: true,
        avatarZoom: true, avatarOffsetX: true, avatarOffsetY: true,
      } },
    },
  });
}
