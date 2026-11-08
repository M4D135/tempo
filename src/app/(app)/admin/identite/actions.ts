'use server';

import { revalidatePath } from 'next/cache';
import { requireAllPermissions } from '@/server/acl/engine';
import { DomainError } from '@/server/services/errors';
import { provisionDevLocalAdmin } from '@/server/services/dev-admin';
import { identityTransitionSummary } from '@/server/services/identity-admin';

export type IdentityActionState =
  | { status: 'idle' }
  | { status: 'success'; message: string }
  | { status: 'error'; message: string };

/** Provisionnement du compte admin local de développement. Le service refuse hors
 *  TEMPO_ENV=dev, sans secret hors source, et borné à l'organisation de l'acteur. */
export async function provisionDevAdminAction(): Promise<IdentityActionState> {
  try {
    const admin = await requireAllPermissions(['user.manage', 'role.manage']);
    const result = await provisionDevLocalAdmin({ id: admin.id, organizationId: admin.organizationId });
    revalidatePath('/admin/identite');
    return { status: 'success', message: result.message };
  } catch (error) {
    if (error instanceof DomainError) return { status: 'error', message: error.message };
    throw error;
  }
}

/** Sonde de joignabilité de l'autorité : aucun secret, aucune URL technique renvoyée. */
export async function testAuthorityAction(): Promise<IdentityActionState> {
  try {
    const admin = await requireAllPermissions(['user.manage', 'role.manage']);
    const state = await identityTransitionSummary(admin.organizationId, { probe: true });
    if (state.mode !== 'shared') {
      return { status: 'success', message: 'Aucune autorité commune n’est active : chaque environnement garde ses propres comptes.' };
    }
    if (state.host) {
      return { status: 'success', message: 'Cet environnement détient le magasin des identités.' };
    }
    return state.authorityReachable
      ? { status: 'success', message: 'Autorité joignable.' }
      : { status: 'error', message: 'Autorité injoignable. Les connexions partagées sont actuellement refusées (aucun repli local).' };
  } catch (error) {
    if (error instanceof DomainError) return { status: 'error', message: error.message };
    throw error;
  }
}
