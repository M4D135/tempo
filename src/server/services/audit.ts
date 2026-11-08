import { db } from '@/server/db';
import type { Prisma } from '@/generated/prisma/client';

type Tx = Prisma.TransactionClient;

export interface AuditInput {
  organizationId: string;
  actorId?: string | null;
  action: string;
  subjectType: string;
  subjectId?: string | null;
  data?: Prisma.InputJsonValue;
}

/** Écrit un événement d'audit. Jamais de motif privé ni de secret dans data. */
export async function audit(input: AuditInput, tx?: Tx): Promise<void> {
  await (tx ?? db).auditEvent.create({
    data: {
      organizationId: input.organizationId,
      actorId: input.actorId ?? null,
      action: input.action,
      subjectType: input.subjectType,
      subjectId: input.subjectId ?? null,
      data: input.data ?? {},
    },
  });
}
