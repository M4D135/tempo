// Constat U2 : hors connexion, router.refresh() échoue et Next bascule en
// navigation complète : la page d'erreur du navigateur remplace l'application.
// Avant toute actualisation automatique, on vérifie donc que le serveur répond
// (navigator.onLine puis /api/health) ; sinon la page reste affichée avec son
// avertissement. experimental.useOffline n'est pas employé : il rejouerait
// les pointages en attente au retour du réseau.

export async function serverReachable(timeoutMs = 4000): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return false;
  try {
    const response = await fetch('/api/health', { cache: 'no-store', signal: AbortSignal.timeout(timeoutMs) });
    return response.ok;
  } catch {
    return false;
  }
}
