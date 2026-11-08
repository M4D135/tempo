export interface AssignedTeamRuleScope {
  actorId: string;
  managerId: string | null;
  editorUserIds: readonly string[];
}

/**
 * Portée métier d'une règle de continuité. La permission ACL est vérifiée par
 * la couche serveur ; cette fonction garantit ensuite l'assignation à l'équipe.
 */
export function canManageAssignedTeamRule(scope: AssignedTeamRuleScope): boolean {
  return scope.managerId === scope.actorId || scope.editorUserIds.includes(scope.actorId);
}
