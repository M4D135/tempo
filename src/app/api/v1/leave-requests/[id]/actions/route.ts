// Transitions d'une demande :
// POST { action: submit | cancel | request-cancellation | approve | reject |
//        request-changes | approve-cancellation | reject-cancellation,
//        version?, comment? }

import { z } from 'zod';
import { handleApi, problem } from '@/server/api';
import { requireUser } from '@/server/auth';
import {
  cancelOwnRequest, decideCancellation, decideRequest, requestCancellation, submitRequest,
} from '@/server/services/leave-requests';

const schema = z.object({
  action: z.enum([
    'submit', 'cancel', 'request-cancellation',
    'approve', 'reject', 'request-changes',
    'approve-cancellation', 'reject-cancellation',
  ]),
  version: z.number().int().optional(),
  comment: z.string().max(2000).optional(),
});

export const POST = handleApi(async (req, { params }) => {
  const user = await requireUser();
  const { id } = await params;
  const body = await req.json().catch(() => null);
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    return problem(400, 'Requête invalide', parsed.error.issues[0]?.message, 'validation');
  }
  const { action, version, comment } = parsed.data;

  const needsVersion = ['approve', 'reject', 'request-changes', 'approve-cancellation', 'reject-cancellation'];
  if (needsVersion.includes(action) && version === undefined) {
    return problem(400, 'Requête invalide', 'Le champ version est requis pour une décision (contrôle de concurrence).', 'version_required');
  }

  const result =
    action === 'submit' ? await submitRequest(user, id)
    : action === 'cancel' ? await cancelOwnRequest(user, id)
    : action === 'request-cancellation' ? await requestCancellation(user, id)
    : action === 'approve' ? await decideRequest(user, id, version!, 'approve', comment)
    : action === 'reject' ? await decideRequest(user, id, version!, 'reject', comment)
    : action === 'request-changes' ? await decideRequest(user, id, version!, 'request_changes', comment)
    : action === 'approve-cancellation' ? await decideCancellation(user, id, version!, true, comment)
    : await decideCancellation(user, id, version!, false, comment);

  return Response.json({ id: result.id, status: result.status, version: result.version });
});
