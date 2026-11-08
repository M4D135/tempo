import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  requireUser: vi.fn(),
  transaction: vi.fn(),
  userFindFirst: vi.fn(),
  userUpdate: vi.fn(),
  audit: vi.fn(),
  mkdir: vi.fn(),
  writeFile: vi.fn(),
  rm: vi.fn(),
  uploadsDir: vi.fn(() => '/safe/uploads'),
  revalidatePath: vi.fn(),
}));

const tx = {
  user: {
    findFirst: mocks.userFindFirst,
    update: mocks.userUpdate,
  },
};

vi.mock('@/server/auth', () => ({ requireUser: mocks.requireUser }));
vi.mock('@/server/db', () => ({
  db: { $transaction: mocks.transaction },
}));
vi.mock('@/server/services/audit', () => ({ audit: mocks.audit }));
vi.mock('@/server/uploads', () => ({ uploadsDir: mocks.uploadsDir }));
vi.mock('next/cache', () => ({ revalidatePath: mocks.revalidatePath }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    mkdir: mocks.mkdir,
    writeFile: mocks.writeFile,
    rm: mocks.rm,
  };
});

import {
  setEmojiAvatarAction,
  updateAvatarFramingAction,
  uploadAvatarAction,
} from '@/app/(app)/profil/avatar-actions';

const actor = { id: 'user-a', organizationId: 'org-a' };

function pngFile(): File {
  const bytes = new Uint8Array(24);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12);
  bytes.set([0, 0, 0, 32], 16);
  bytes.set([0, 0, 0, 32], 20);
  return new File([bytes], 'photo.png', { type: 'image/png' });
}

function uploadForm(file: File): FormData {
  const form = new FormData();
  form.set('avatar', file);
  form.set('zoom', '1.25');
  form.set('offsetX', '4');
  form.set('offsetY', '-3');
  return form;
}

describe('mutations sécurisées de l’avatar utilisateur', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireUser.mockResolvedValue(actor);
    mocks.userFindFirst.mockResolvedValue({ avatarImage: 'avatars/old.png' });
    mocks.userUpdate.mockResolvedValue({ id: actor.id });
    mocks.audit.mockResolvedValue(undefined);
    mocks.mkdir.mockResolvedValue(undefined);
    mocks.writeFile.mockResolvedValue(undefined);
    mocks.rm.mockResolvedValue(undefined);
    mocks.transaction.mockImplementation(
      (callback: (client: typeof tx) => unknown) => callback(tx),
    );
  });

  it('atomise mise à jour et audit avant de supprimer l’ancienne image', async () => {
    await expect(setEmojiAvatarAction('🚀', '#abcdef', {
      zoom: 1.2,
      offsetX: 4,
      offsetY: -6,
    })).resolves.toEqual({ ok: true });

    expect(mocks.userFindFirst).toHaveBeenCalledWith({
      where: { id: actor.id, organizationId: actor.organizationId },
      select: { avatarImage: true },
    });
    expect(mocks.userUpdate).toHaveBeenCalledWith({
      where: { id: actor.id },
      data: expect.objectContaining({
        avatarEmoji: '🚀',
        avatarColor: '#ABCDEF',
        avatarImage: null,
        avatarZoom: 1.2,
        avatarOffsetX: 4,
        avatarOffsetY: -6,
      }),
    });
    expect(mocks.audit).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: actor.organizationId,
        actorId: actor.id,
        action: 'user.avatar.update',
        subjectId: actor.id,
      }),
      tx,
    );
    expect(mocks.rm).toHaveBeenCalledWith(
      '/safe/uploads/avatars/old.png',
      { force: true },
    );
  });

  it('ne supprime pas l’ancienne image si l’audit annule la transaction', async () => {
    mocks.audit.mockRejectedValue(new Error('audit indisponible'));

    await expect(setEmojiAvatarAction('🚀', '#abcdef')).rejects.toThrow(
      'audit indisponible',
    );

    expect(mocks.rm).not.toHaveBeenCalled();
  });

  it('ne supprime jamais un chemin historique hors du dossier avatars', async () => {
    mocks.userFindFirst.mockResolvedValue({ avatarImage: '../../secret.txt' });

    await expect(setEmojiAvatarAction('🚀', '#abcdef')).resolves.toEqual({ ok: true });

    expect(mocks.rm).not.toHaveBeenCalled();
  });

  it('persiste couleur et cadrage ensemble pour un avatar existant', async () => {
    await expect(updateAvatarFramingAction({
      color: '#12abef',
      zoom: 1.35,
      offsetX: 8,
      offsetY: -5,
    })).resolves.toEqual({ ok: true });

    expect(mocks.userUpdate).toHaveBeenCalledWith({
      where: { id: actor.id },
      data: {
        avatarColor: '#12ABEF',
        avatarZoom: 1.35,
        avatarOffsetX: 8,
        avatarOffsetY: -5,
      },
    });
    expect(mocks.audit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'user.avatar.frame',
        data: {
          zoom: 1.35,
          offsetX: 8,
          offsetY: -5,
          color: '#12ABEF',
        },
      }),
      tx,
    );
  });

  it('refuse une couleur de cadrage invalide avant la transaction', async () => {
    await expect(updateAvatarFramingAction({
      color: 'red',
      zoom: 1,
      offsetX: 0,
      offsetY: 0,
    })).resolves.toEqual({ ok: false, error: 'Couleur invalide.' });

    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it('stocke un upload sous un nom aléatoire privé et l’audite dans la transaction', async () => {
    await expect(uploadAvatarAction(uploadForm(pngFile()))).resolves.toEqual({ ok: true });

    expect(mocks.mkdir).toHaveBeenCalledWith(
      '/safe/uploads/avatars',
      { recursive: true, mode: 0o700 },
    );
    expect(mocks.writeFile).toHaveBeenCalledWith(
      expect.stringMatching(/^\/safe\/uploads\/avatars\/[0-9a-f]{48}\.png$/),
      expect.any(Uint8Array),
      { mode: 0o600 },
    );
    expect(mocks.userUpdate).toHaveBeenCalledWith({
      where: { id: actor.id },
      data: expect.objectContaining({
        avatarImage: expect.stringMatching(/^avatars\/[0-9a-f]{48}\.png$/),
        avatarEmoji: null,
        avatarZoom: 1.25,
        avatarOffsetX: 4,
        avatarOffsetY: -3,
      }),
    });
    expect(mocks.audit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'user.avatar.update',
        data: expect.objectContaining({
          kind: 'image',
          width: 32,
          height: 32,
          frames: 1,
        }),
      }),
      tx,
    );
    expect(mocks.rm).toHaveBeenCalledWith(
      '/safe/uploads/avatars/old.png',
      { force: true },
    );
  });

  it('nettoie seulement le nouvel upload si la transaction échoue', async () => {
    mocks.audit.mockRejectedValue(new Error('audit indisponible'));

    await expect(uploadAvatarAction(uploadForm(pngFile()))).rejects.toThrow(
      'audit indisponible',
    );

    expect(mocks.rm).toHaveBeenCalledTimes(1);
    expect(mocks.rm).toHaveBeenCalledWith(
      expect.stringMatching(/^\/safe\/uploads\/avatars\/[0-9a-f]{48}\.png$/),
      { force: true },
    );
    expect(mocks.rm).not.toHaveBeenCalledWith(
      '/safe/uploads/avatars/old.png',
      expect.anything(),
    );
  });

  it('refuse un faux fichier image avant tout accès disque ou base', async () => {
    const result = await uploadAvatarAction(uploadForm(
      new File(['<script>alert(1)</script>'], 'avatar.png', { type: 'image/png' }),
    ));

    expect(result).toEqual({
      ok: false,
      error: 'Format non pris en charge — PNG, JPEG, WebP ou GIF uniquement.',
    });
    expect(mocks.mkdir).not.toHaveBeenCalled();
    expect(mocks.writeFile).not.toHaveBeenCalled();
    expect(mocks.transaction).not.toHaveBeenCalled();
  });
});
