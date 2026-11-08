// Sert les images d'avatar importées — authentification requise,
// nom de stockage aléatoire, jamais d'exécution ni de rendu HTML.

import { NextResponse } from 'next/server';
import { lstat, readFile } from 'node:fs/promises';
import path from 'node:path';
import { db } from '@/server/db';
import { AuthError, requireUser, type SessionUser } from '@/server/auth';
import { uploadsDir } from '@/server/uploads';

const CONTENT_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

export async function GET(
  _req: Request,
  { params }: { params: Promise<{ userId: string }> },
) {
  let viewer: SessionUser;
  try {
    // Même garde que les API : le renouvellement obligatoire du mot de passe
    // ne doit pas laisser fuiter les avatars.
    viewer = await requireUser();
  } catch (error) {
    if (error instanceof AuthError) {
      return new NextResponse(null, { status: error.status });
    }
    throw error;
  }
  const { userId } = await params;
  const user = await db.user.findFirst({
    where: { id: userId, organizationId: viewer.organizationId },
    select: { avatarImage: true },
  });
  if (!user?.avatarImage) return new NextResponse(null, { status: 404 });

  // Le chemin stocké est strictement contrôlé à l'écriture ; on reverrouille ici.
  const safe = path.posix.normalize(user.avatarImage.replaceAll('\\', '/'));
  if (
    safe.startsWith('../')
    || safe.startsWith('/')
    || !safe.startsWith('avatars/')
  ) return new NextResponse(null, { status: 404 });
  const extension = path.posix.extname(safe).toLowerCase();
  const type = CONTENT_TYPES[extension];
  if (!type) return new NextResponse(null, { status: 404 });
  const root = path.resolve(uploadsDir());
  const full = path.resolve(root, safe);
  if (!full.startsWith(`${root}${path.sep}`)) {
    return new NextResponse(null, { status: 404 });
  }

  try {
    const metadata = await lstat(full);
    if (!metadata.isFile() || metadata.isSymbolicLink()) {
      return new NextResponse(null, { status: 404 });
    }
    const data = await readFile(full);
    return new NextResponse(new Uint8Array(data), {
      headers: {
        'Content-Type': type,
        // L'URL est stable alors que le fichier peut être remplacé ou l'accès
        // révoqué : aucun cache navigateur ne doit survivre à ces changements.
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Disposition': 'inline',
      },
    });
  } catch {
    return new NextResponse(null, { status: 404 });
  }
}
