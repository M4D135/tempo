import { tempo } from '@/server/tempo';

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

export function buildApprovalChain(input: BuildChainInput): PlannedStep[] {
  return tempo('buildApprovalChain', { ...input, users: Object.fromEntries(input.users) }, WorkflowError);
}
