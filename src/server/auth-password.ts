// Hachage de mots de passe — module sans dépendance Next.js
// (utilisé aussi par le seed et les scripts CLI). Versions asynchrones :
// bcrypt est coûteux et ne doit jamais bloquer l'event loop du serveur.

import bcrypt from 'bcryptjs';

export function hashPassword(password: string): Promise<string> {
  return bcrypt.hash(password, 12);
}

export function verifyPassword(password: string, hash: string): Promise<boolean> {
  return bcrypt.compare(password, hash);
}
