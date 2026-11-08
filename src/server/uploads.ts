import path from 'node:path';

/** Répertoire de stockage des fichiers importés (avatars…). */
export function uploadsDir(): string {
  return process.env.UPLOADS_DIR
    ? path.resolve(process.env.UPLOADS_DIR)
    : path.resolve(process.cwd(), 'var', 'uploads');
}
