// Gardes des pages (constat U3). Une page ne jette jamais pour une session
// expirée ou un droit manquant : sans session, redirection vers /login (par
// requirePageUser) ; sans droit, retour à l'accueil, comme /poser et
// /projection-equipe. Les actions et routes API gardent les gardes qui jettent.

import { redirect } from 'next/navigation';
import { requirePageUser, type SessionUser } from '@/server/auth';
import { checkAnyPermission, checkPermission, getEffectivePermissions } from '@/server/acl/engine';
import type { Permission } from '@/server/acl/permissions';

export async function requirePagePermission(permission: Permission): Promise<SessionUser> {
  const user = await requirePageUser();
  if (!(await checkPermission(user.id, permission))) redirect('/accueil');
  return user;
}

export async function requirePageAnyPermission(permissions: readonly Permission[]): Promise<SessionUser> {
  const user = await requirePageUser();
  if (!(await checkAnyPermission(user.id, permissions))) redirect('/accueil');
  return user;
}

export async function requirePageAllPermissions(permissions: readonly Permission[]): Promise<SessionUser> {
  const user = await requirePageUser();
  const effective = await getEffectivePermissions(user.id);
  if (!permissions.every((permission) => effective.has(permission))) redirect('/accueil');
  return user;
}
