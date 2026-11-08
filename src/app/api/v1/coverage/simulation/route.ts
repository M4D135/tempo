import { z } from 'zod';
import { handleApi, problem } from '@/server/api';
import { requireUser } from '@/server/auth';
import { simulateRequest } from '@/server/services/leave-requests';
import { isValidISODate } from '@/lib/dates';

const schema = z.object({
  leaveTypeId: z.string().min(1),
  startDate: z.string().refine(isValidISODate),
  endDate: z.string().refine(isValidISODate),
  startPart: z.enum(['FULL', 'MORNING', 'AFTERNOON']).default('FULL'),
  endPart: z.enum(['FULL', 'MORNING', 'AFTERNOON']).default('FULL'),
});

export const GET = handleApi(async (req) => {
  const user = await requireUser();
  const url = new URL(req.url);
  const parsed = schema.safeParse({
    leaveTypeId: url.searchParams.get('leaveTypeId'),
    startDate: url.searchParams.get('startDate'),
    endDate: url.searchParams.get('endDate'),
    startPart: url.searchParams.get('startPart') ?? undefined,
    endPart: url.searchParams.get('endPart') ?? undefined,
  });
  if (!parsed.success) {
    return problem(400, 'Requête invalide', 'Paramètres attendus : leaveTypeId, startDate, endDate.', 'validation');
  }
  const result = await simulateRequest(user, parsed.data);
  return Response.json({
    duration: {
      calendarDays: result.duration.calendarDays,
      chargedDays: result.duration.chargedDays,
      holidaysSkipped: result.duration.holidaysSkipped,
    },
    perYear: result.perYear,
    balance: result.balance,
    coverage: {
      blocked: result.coverage.blocked,
      alerts: result.coverage.alerts,
      worst: result.coverage.worst,
    },
    policyNotices: result.policyNotices,
  });
});
