// Point d'entrée commun des routes /api/internal/identity/*.
//
// Seul le processus HÔTE du magasin sert ces routes : un client (DEV) qui les
// reçoit répond 404 comme n'importe quelle route inconnue. L'opération est
// portée par le fichier de route, jamais par le corps de la requête.

import { handleIdentityOperation } from '@/server/identity/authority-server';
import { isIdentityHost } from '@/server/identity/config';
import { db } from '@/server/db';
import { logger } from '@/lib/logger';

export async function identityRoute(op: string, request: Request): Promise<Response> {
  if (!isIdentityHost()) {
    return Response.json({ error: 'not_found' }, { status: 404, headers: { 'cache-control': 'no-store' } });
  }
  try {
    return await handleIdentityOperation(op, request, { transact: (fn) => db.$transaction(fn) });
  } catch (error) {
    // Une panne du magasin est une indisponibilité technique, jamais un refus
    // d'identifiants : le client la traitera comme telle (aucun fallback local).
    logger.error({ err: error instanceof Error ? error.message : String(error), op }, 'identity.operation_failed');
    return Response.json(
      { error: 'authority_unavailable' },
      { status: 503, headers: { 'cache-control': 'no-store' } },
    );
  }
}
