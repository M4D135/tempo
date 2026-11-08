import type { Permission } from './permissions';

/**
 * PostgreSQL `Json.array_contains` attend un fragment JSON. Pour un tableau de
 * permissions, il faut donc fournir `[permission]`, jamais la chaîne seule.
 */
export function permissionArrayContains(permission: Permission): Permission[] {
  return [permission];
}
