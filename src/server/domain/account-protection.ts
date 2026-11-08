/**
 * Un compte plateforme ne peut être administré que par un autre compte
 * plateforme. Les permissions tenant (`user.manage`) ne suffisent jamais.
 */
export function canManageProtectedAccount(
  actorIsSuperAdmin: boolean,
  targetIsSuperAdmin: boolean,
): boolean {
  return !targetIsSuperAdmin || actorIsSuperAdmin;
}
