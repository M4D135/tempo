import { db } from '@/server/db';
import { logger } from '@/lib/logger';
import { currentRuntimeEnvironment } from '@/server/runtime-environment';

export const dynamic = 'force-dynamic';

export async function GET(): Promise<Response> {
  const environment = currentRuntimeEnvironment();
  try {
    await db.$queryRaw`SELECT 1`;
    return Response.json(
      { status: 'ok', environment },
      {
        headers: {
          'Cache-Control': 'no-store',
          'X-Tempo-Environment': environment,
        },
      },
    );
  } catch (error) {
    logger.error(
      { err: error instanceof Error ? error.message : String(error), environment },
      'health.database_unavailable',
    );
    return Response.json(
      { status: 'unavailable', environment },
      {
        status: 503,
        headers: {
          'Cache-Control': 'no-store',
          'X-Tempo-Environment': environment,
        },
      },
    );
  }
}
