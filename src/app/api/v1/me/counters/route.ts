// Constat U10 : compteurs de la coquille relus par le navigateur au retour
// au premier plan puis toutes les trois minutes.
import { requireUser } from '@/server/auth';
import { handleApi } from '@/server/api';
import { getShellCounters } from '@/server/services/shell-counters';

export const dynamic = 'force-dynamic';

export const GET = handleApi(async () => {
  const user = await requireUser();
  return Response.json(await getShellCounters(user), { headers: { 'Cache-Control': 'no-store' } });
});
