import { rm } from 'node:fs/promises';
import path from 'node:path';
import { uploadsDir } from '@/server/uploads';

/**
 * Supprime uniquement un fichier résolu sous var/uploads/avatars. Les anciens
 * chemins malformés ou sortant du répertoire privé sont ignorés.
 */
export async function removeStoredAvatarImage(relativePath: string | null): Promise<void> {
  if (!relativePath) return;
  const normalized = path.posix.normalize(relativePath.replaceAll('\\', '/'));
  if (
    normalized.startsWith('../')
    || normalized.startsWith('/')
    || !normalized.startsWith('avatars/')
  ) return;
  const root = path.resolve(uploadsDir());
  const target = path.resolve(root, normalized);
  if (!target.startsWith(`${root}${path.sep}`)) return;
  await rm(target, { force: true }).catch(() => {});
}
