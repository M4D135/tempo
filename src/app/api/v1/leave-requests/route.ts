import { z } from 'zod';
import { db } from '@/server/db';
import { handleApi, problem } from '@/server/api';
import { requireUser } from '@/server/auth';
import { createRequest } from '@/server/services/leave-requests';
import { isValidISODate } from '@/lib/dates';

const isoDate = z.string().refine(isValidISODate, 'Date invalide (YYYY-MM-DD).');

const createSchema = z.object({
  leaveTypeId: z.string().min(1),
  startDate: isoDate,
  endDate: isoDate,
  startPart: z.enum(['FULL', 'MORNING', 'AFTERNOON']).default('FULL'),
  endPart: z.enum(['FULL', 'MORNING', 'AFTERNOON']).default('FULL'),
  publicComment: z.string().max(2000).nullable().optional(),
  privateReason: z.string().max(2000).nullable().optional(),
  backupUserId: z.string().optional(),
  handoverNote: z.string().max(4000).optional(),
});

export const GET = handleApi(async (req) => {
  const user = await requireUser();
  const url = new URL(req.url);
  const status = url.searchParams.get('status');
  const page = Math.max(1, Number(url.searchParams.get('page')) || 1);
  const pageSize = Math.min(100, Math.max(1, Number(url.searchParams.get('pageSize')) || 25));

  const where = {
    organizationId: user.organizationId,
    userId: user.id,
    ...(status ? { status: status as never } : {}),
  };
  const [items, total] = await Promise.all([
    db.leaveRequest.findMany({
      where,
      orderBy: { startDate: 'desc' },
      skip: (page - 1) * pageSize,
      take: pageSize,
      include: { leaveType: { select: { code: true, label: true } } },
    }),
    db.leaveRequest.count({ where }),
  ]);
  return Response.json({
    items: items.map((r) => ({
      id: r.id,
      leaveType: r.leaveType,
      startDate: r.startDate,
      endDate: r.endDate,
      startPart: r.startPart,
      endPart: r.endPart,
      chargedQuantity: Number(r.chargedQuantity),
      status: r.status,
      version: r.version,
      submittedAt: r.submittedAt,
    })),
    page,
    pageSize,
    total,
  });
});

export const POST = handleApi(async (req) => {
  const user = await requireUser();
  const body = await req.json().catch(() => null);
  const parsed = createSchema.safeParse(body);
  if (!parsed.success) {
    return problem(400, 'Requête invalide', parsed.error.issues[0]?.message, 'validation');
  }
  const request = await createRequest(user, {
    ...parsed.data,
    publicComment: parsed.data.publicComment ?? null,
    privateReason: parsed.data.privateReason ?? null,
    backupUserId: parsed.data.backupUserId ?? null,
    handoverNote: parsed.data.handoverNote ?? null,
  });
  return Response.json({ id: request.id, status: request.status, version: request.version }, { status: 201 });
});
