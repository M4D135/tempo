// Construction de la chaîne d'approbation d'une demande.
// Les étapes sont matérialisées à la soumission (l'historique conserve le
// workflow réellement appliqué, même si la configuration change ensuite).

export interface ApproverCandidate {
  id: string;
  managerId: string | null;
  role: 'EMPLOYEE' | 'MANAGER' | 'ADMIN' | 'AUDITOR';
  status: 'ACTIVE' | 'DISABLED';
}

export interface ActiveDelegation {
  delegatorId: string;
  delegateId: string;
}

export interface PlannedStep {
  sequence: number;
  approverUserId: string;
  delegatedFromUserId: string | null;
}

export class WorkflowError extends Error {
  constructor(public code: string, message: string) {
    super(message);
    this.name = 'WorkflowError';
  }
}

export interface BuildChainInput {
  requesterId: string;
  /** Tous les utilisateurs actifs nécessaires à la résolution (manager, n+2, admins). */
  users: Map<string, ApproverCandidate>;
  /** Identifiants des administrateurs actifs, dans un ordre stable. */
  adminIds: string[];
  /** Managers des équipes principales/secondaires actives sur la demande. */
  teamManagerIds?: string[];
  /** Délégations actives au moment de la soumission. */
  delegations: ActiveDelegation[];
  /** Quantité déduite en jours. */
  chargedDays: number;
  /** Seuil au-delà duquel une validation supplémentaire est requise (null = jamais). */
  extraApprovalThresholdDays: number | null;
}

/**
 * Résout un approbateur effectif en appliquant une délégation active.
 * Résolution à un seul niveau : une délégation ne se re-délègue pas
 * (c'est ce qui garantit l'absence de boucle).
 */
function applyDelegation(
  approverId: string,
  delegations: ActiveDelegation[],
  requesterId: string,
  users: Map<string, ApproverCandidate>,
): { approverUserId: string; delegatedFromUserId: string | null } {
  const d = delegations.find((x) => x.delegatorId === approverId);
  if (d && d.delegateId !== approverId && d.delegateId !== requesterId) {
    // Un délégataire inconnu ou désactivé ne reçoit rien : retour au délégant.
    const delegate = users.get(d.delegateId);
    if (delegate && delegate.status === 'ACTIVE') {
      return { approverUserId: d.delegateId, delegatedFromUserId: approverId };
    }
  }
  return { approverUserId: approverId, delegatedFromUserId: null };
}

function isUsable(u: ApproverCandidate | undefined, requesterId: string): u is ApproverCandidate {
  return !!u && u.status === 'ACTIVE' && u.id !== requesterId;
}

/**
 * Chaîne d'approbation :
 *  1. Manager direct puis managers des équipes concernées, tous dédupliqués.
 *  2. Sans aucun manager utilisable : premier admin.
 *  3. Si chargedDays > seuil : manager du manager (sinon admin), dédupliqué.
 */
export function buildApprovalChain(input: BuildChainInput): PlannedStep[] {
  const {
    requesterId,
    users,
    adminIds,
    teamManagerIds = [],
    delegations,
    chargedDays,
    extraApprovalThresholdDays,
  } = input;
  const requester = users.get(requesterId);
  if (!requester) throw new WorkflowError('unknown_requester', 'Demandeur inconnu.');

  const fallbackAdmin = (exclude: Set<string>): string | null => {
    for (const id of adminIds) {
      const admin = users.get(id);
      if (isUsable(admin, requesterId) && !exclude.has(id)) return id;
    }
    return null;
  };

  const chosen: Array<{ approverUserId: string; delegatedFromUserId: string | null }> = [];
  const used = new Set<string>();

  // Premier niveau : le manager hiérarchique et chaque manager d'équipe touchée
  // doivent valider. Un même compte ou délégataire n'apparaît qu'une fois.
  const manager = requester.managerId ? users.get(requester.managerId) : undefined;
  const firstLevelIds = [
    ...(isUsable(manager, requesterId) ? [manager.id] : []),
    ...teamManagerIds,
  ];
  for (const candidateId of firstLevelIds) {
    const candidate = users.get(candidateId);
    if (!isUsable(candidate, requesterId) || used.has(candidateId)) continue;
    const step = applyDelegation(candidateId, delegations, requesterId, users);
    used.add(candidateId);
    if (used.has(step.approverUserId) && step.approverUserId !== candidateId) continue;
    chosen.push(step);
    used.add(step.approverUserId);
  }
  if (chosen.length === 0) {
    const adminId = fallbackAdmin(used);
    if (!adminId) {
      throw new WorkflowError('no_approver', 'Aucun approbateur disponible pour cette demande.');
    }
    const step = applyDelegation(adminId, delegations, requesterId, users);
    chosen.push(step);
    used.add(adminId);
    used.add(step.approverUserId);
  }

  // Étape 2 : validation supplémentaire au-delà du seuil.
  if (extraApprovalThresholdDays !== null && chargedDays > extraApprovalThresholdDays) {
    let secondId: string | null = null;
    if (isUsable(manager, requesterId) && manager.managerId) {
      const grand = users.get(manager.managerId);
      if (isUsable(grand, requesterId) && !used.has(grand.id)) secondId = grand.id;
    }
    if (!secondId) secondId = fallbackAdmin(used);
    if (secondId) {
      const step = applyDelegation(secondId, delegations, requesterId, users);
      if (!used.has(step.approverUserId)) {
        chosen.push(step);
        used.add(secondId);
        used.add(step.approverUserId);
      }
    }
    // Pas de second approbateur distinct disponible : l'étape 1 suffit.
  }

  return chosen.map((c, i) => ({ sequence: i + 1, ...c }));
}
