import { lstat, readFile } from 'node:fs/promises';
import path from 'node:path';
import { NextResponse } from 'next/server';
import { AuthError, requireUser, type SessionUser } from '@/server/auth';
import { db } from '@/server/db';
import { uploadsDir } from '@/server/uploads';

const CONTENT_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ teamId: string }> },
) {
  let viewer: SessionUser;
  try {
    viewer = await requireUser();
  } catch (error) {
    if (error instanceof AuthError) {
      return new NextResponse(null, { status: error.status });
    }
    throw error;
  }

  const { teamId } = await params;
  const team = await db.team.findFirst({
    where: {
      id: teamId,
      organizationId: viewer.organizationId,
      avatarKind: 'IMAGE',
    },
    select: { avatarValue: true },
  });
  if (!team?.avatarValue) return new NextResponse(null, { status: 404 });

  const relativePath = path.posix.normalize(team.avatarValue.replaceAll('\\', '/'));
  if (
    relativePath.startsWith('../')
    || relativePath.startsWith('/')
    || !relativePath.startsWith('team-avatars/')
  ) return new NextResponse(null, { status: 404 });

  const extension = path.posix.extname(relativePath).toLowerCase();
  const contentType = CONTENT_TYPES[extension];
  if (!contentType) return new NextResponse(null, { status: 404 });

  const root = path.resolve(uploadsDir());
  const fullPath = path.resolve(root, relativePath);
  if (!fullPath.startsWith(`${root}${path.sep}`)) {
    return new NextResponse(null, { status: 404 });
  }

  try {
    const metadata = await lstat(fullPath);
    if (!metadata.isFile() || metadata.isSymbolicLink()) {
      return new NextResponse(null, { status: 404 });
    }
    const data = await readFile(fullPath);
    return new NextResponse(new Uint8Array(data), {
      headers: {
        'Content-Type': contentType,
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Disposition': 'inline',
      },
    });
  } catch {
    return new NextResponse(null, { status: 404 });
  }
}
