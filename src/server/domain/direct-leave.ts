/** L'ACL effective est calculée par le serveur, après refus individuels. */
export function directLeaveReason(
  autoApprove: boolean,
  permissions: ReadonlySet<string> | null,
): 'trust' | 'responsibility' | null {
  if (!permissions) return null;
  if (permissions.has('request.approve.team') || permissions.has('request.approve.any')) return 'responsibility';
  return autoApprove ? 'trust' : null;
}
