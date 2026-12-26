import { tempo } from '@/server/tempo';

/** L'ACL effective est calculée par le serveur, après refus individuels. */
export function directLeaveReason(
  autoApprove: boolean,
  permissions: ReadonlySet<string> | null,
): 'trust' | 'responsibility' | null {
  return tempo('directLeaveReason', [autoApprove, permissions ? [...permissions] : null]);
}
