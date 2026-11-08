import { db } from '@/server/db';

/**
 * Audit d'un échec de connexion (P0-5).
 * organizationId est null : l'événement est GLOBAL (vu par l'opérateur),
 * pas rattaché à un tenant — l'email peut ne pas être provisionné,
 * ou il s'agit d'une tentative de replay (state mismatch).
 * Best-effort : ne bloque jamais le flux de login.
 */
export function recordLoginFailure(action: string, data: object) {
  return db.auditEvent
    .create({
      data: {
        organizationId: null,
        actorId: null,
        action,
        subjectType: 'auth',
        subjectId: null,
        data,
      },
    })
    .catch(() => {});
}
