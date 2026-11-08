'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { requireUser } from '@/server/auth';
import { actionInput } from '@/server/action-input';
import { LEGAL_TEXT_KINDS, LEGAL_TEXT_PAGES } from '@/server/domain/legal-texts';
import { setLegalText } from '@/server/services/legal-texts';
import { DomainError } from '@/server/services/errors';

/** Constat R3 : refus rendu dans l'état du formulaire, saisie conservée. */
export type LegalTextFormState = { ok?: true; removed?: boolean; error?: string; values?: Record<string, string> };

export async function saveLegalTextAction(_previous: LegalTextFormState, formData: FormData): Promise<LegalTextFormState> {
  const values = { kind: String(formData.get('kind') ?? ''), body: String(formData.get('body') ?? '') };
  try {
    const user = await requireUser();
    // La longueur est bornée par le domaine, avec un message qui dit quoi faire.
    const input = actionInput(z.object({ kind: z.enum(LEGAL_TEXT_KINDS), body: z.string() }), values);
    const saved = await setLegalText(user, input.kind, input.body);
    revalidatePath('/admin/textes-publics');
    revalidatePath(LEGAL_TEXT_PAGES[input.kind].path);
    return { ok: true, removed: saved === null };
  } catch (error) {
    if (error instanceof DomainError) return { error: error.message, values };
    throw error;
  }
}
