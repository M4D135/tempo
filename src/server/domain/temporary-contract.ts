// Le statut « contrat temporaire » est une donnée RH : il n'est montré qu'aux
// personnes qui encadrent ou administrent (repère discret au calendrier, export).
// Règle unique, partagée par toutes les surfaces qui l'affichent.

export const TEMPORARY_CONTRACT_VIEW_PERMISSIONS = [
  'user.manage',
  'request.view.all',
  'request.approve.team',
  'request.approve.any',
] as const;

export function canSeeTemporaryContract(permissions: ReadonlySet<string> | null | undefined): boolean {
  if (!permissions) return false;
  return TEMPORARY_CONTRACT_VIEW_PERMISSIONS.some((permission) => permissions.has(permission));
}

/** Valeur à transmettre au rendu : jamais vraie si le lecteur ne doit pas la voir. */
export function visibleTemporaryContract(temporaryContract: boolean | null | undefined, viewerCanSee: boolean): boolean {
  return viewerCanSee && temporaryContract === true;
}

/**
 * Filtre « Contrat temporaire » de la liste d'administration : actif seulement
 * tant qu'il reste des comptes concernés. Quand le dernier disparaît, l'état
 * est réinitialisé côté écran — le filtre ne doit pas se réactiver tout seul à
 * la création du prochain compte temporaire et masquer la liste à ce moment-là.
 */
export function temporaryFilterActive(input: { onlyTemporary: boolean; temporaryCount: number }): boolean {
  return input.onlyTemporary && input.temporaryCount > 0;
}
