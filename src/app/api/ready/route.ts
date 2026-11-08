import { currentRuntimeEnvironment } from '@/server/runtime-environment';

export const dynamic = 'force-dynamic';

// Endpoint de readiness : confirme que le processus est vivant et peut
// servir des requêtes. Pas de check DB (c'est le rôle de /health).
// Utilisé par les load balancers et les probes de déploiement.
export async function GET(): Promise<Response> {
  const environment = currentRuntimeEnvironment();
  return Response.json(
    { status: 'ready', environment, uptime: process.uptime() },
    {
      headers: {
        'Cache-Control': 'no-store',
        'X-Tempo-Environment': environment,
      },
    },
  );
}
