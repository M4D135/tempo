'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { z } from 'zod';
import { db } from '@/server/db';
import { requireUser } from '@/server/auth';
import { safeNotificationTarget } from '@/server/domain/notifications';
import { actionId, actionInput } from '@/server/action-input';

export async function markAllReadAction(): Promise<void> {
  const user = await requireUser();
  await db.notification.updateMany({
    where: { userId: user.id, readAt: null },
    data: { readAt: new Date() },
  });
  revalidatePath('/notifications');
}

export async function markReadAction(id: string): Promise<void> {
  const user = await requireUser();
  const input = actionInput(z.object({ id: actionId }), { id });
  await db.notification.updateMany({
    where: { id: input.id, userId: user.id },
    data: { readAt: new Date() },
  });
  revalidatePath('/notifications');
}

/** Ouvre la cible d'une notification en la marquant lue au passage. */
export async function openNotificationAction(id: string): Promise<void> {
  const user = await requireUser();
  const input = actionInput(z.object({ id: actionId }), { id });
  const notification = await db.notification.findFirst({
    where: { id: input.id, userId: user.id },
  });
  if (notification && !notification.readAt) {
    await db.notification.update({ where: { id: input.id }, data: { readAt: new Date() } });
  }
  revalidatePath('/notifications');
  redirect(safeNotificationTarget(notification?.actionUrl));
}
