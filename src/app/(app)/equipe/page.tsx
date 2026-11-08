import { redirect } from 'next/navigation';

// Compatibilité avec les anciens favoris : la vue équipe fait désormais
// partie du calendrier unifié.
export default function TeamPage() {
  redirect('/calendrier?affichage=compact&periode=semaine');
}
