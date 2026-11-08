'use server';

import { createHash } from 'node:crypto';
import { revalidatePath } from 'next/cache';
import { requireAllPermissions } from '@/server/acl/engine';
import { withSerializable } from '@/server/services/transactions';
import {
  applyUserImport,
  parseUserImportRows,
  previewUserImport,
  type UserImportApplyResult,
  type UserImportPreview,
} from '@/server/services/user-import';

const MAX_FILE_BYTES = 2 * 1024 * 1024; // 2 Mo

export type UserImportActionResult =
  | { ok: true; kind: 'preview'; preview: UserImportPreview }
  | { ok: true; kind: 'apply'; result: UserImportApplyResult }
  | { ok: false; error: string };

async function readUpload(formData: FormData): Promise<{ filename: string; text: string; fileHash: string } | { error: string }> {
  const file = formData.get('file');
  if (!(file instanceof File)) return { error: 'Aucun fichier fourni.' };
  if (file.size > MAX_FILE_BYTES) return { error: 'Fichier trop volumineux (2 Mo maximum).' };
  const filename = file.name || 'import.csv';
  const lower = filename.toLowerCase();
  if (!lower.endsWith('.csv') && !lower.endsWith('.txt')) {
    return { error: 'Format non pris en charge : fournissez un fichier .csv.' };
  }
  const buffer = Buffer.from(await file.arrayBuffer());
  const fileHash = createHash('sha256').update(buffer).digest('hex');
  return { filename, text: buffer.toString('utf8'), fileHash };
}

/** Analyse à blanc : rien n'est écrit, retourne l'aperçu (lignes, problèmes, compte à créer). */
export async function previewUserImportAction(formData: FormData): Promise<UserImportActionResult> {
  const actor = await requireAllPermissions(['user.manage', 'role.manage']);
  const uploaded = await readUpload(formData);
  if ('error' in uploaded) return { ok: false, error: uploaded.error };
  const parsed = parseUserImportRows(uploaded.text);
  const preview = await previewUserImport(parsed, uploaded.filename, uploaded.fileHash, actor);
  return { ok: true, kind: 'preview', preview };
}

/** Application transactionnelle : crée les comptes valides, retourne les mots de passe provisoires. */
export async function applyUserImportAction(formData: FormData): Promise<UserImportActionResult> {
  // L'application peut créer un ADMIN : ne jamais se contenter de user.manage,
  // y compris lors d'un appel direct de l'action serveur.
  const actor = await requireAllPermissions(['user.manage', 'role.manage']);
  const uploaded = await readUpload(formData);
  if ('error' in uploaded) return { ok: false, error: uploaded.error };
  const parsed = parseUserImportRows(uploaded.text);
  if (parsed.candidates.length === 0) {
    return { ok: false, error: 'Aucun compte valide à créer dans ce fichier.' };
  }
  if (parsed.issues.some((i) => i.severity === 'error')) {
    return { ok: false, error: 'Le fichier contient des erreurs — corrigez-les avant d’appliquer.' };
  }
  try {
    const result = await withSerializable(
      async (tx) => applyUserImport(parsed, uploaded.filename, uploaded.fileHash, actor, tx),
      { timeout: 60_000 },
    );
    revalidatePath('/admin/utilisateurs');
    return { ok: true, kind: 'apply', result };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (message.includes('Unique constraint') || message.includes('unique')) {
      return { ok: false, error: 'Un des emails existe déjà. Réessayez avec un fichier à jour.' };
    }
    throw e;
  }
}
