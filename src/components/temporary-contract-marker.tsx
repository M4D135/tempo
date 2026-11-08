/**
 * Repère volontairement discret, sans attribut title ni infobulle (décision
 * de David). Il n'est rendu que si le serveur a déjà vérifié que le lecteur
 * peut voir ce statut (canSeeTemporaryContract) : la valeur reçue est
 * toujours fausse pour les autres lecteurs.
 */
export function TemporaryContractMarker({ temporary }: { temporary?: boolean }) {
  if (!temporary) return null;
  return (
    <span className="ml-1 inline-flex shrink-0 items-center align-middle" data-temporary-contract>
      <span aria-hidden className="inline-block h-1.5 w-1.5 rounded-full border border-current text-muted" />
      <span className="sr-only">, contrat temporaire</span>
    </span>
  );
}
