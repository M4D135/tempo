import { randomBytes } from 'node:crypto';

// Request ID unique par requête : 12 octets aléatoires en hex (24 chars).
// Injecté dans les logs et retourné en header X-Request-Id pour corréler
// les erreurs côté client avec les logs serveur.
export function newRequestId(): string {
  return randomBytes(12).toString('hex');
}
