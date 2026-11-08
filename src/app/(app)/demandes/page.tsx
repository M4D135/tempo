// Redirection : la liste des demandes est fusionnée dans « Mes congés ».
// /demandes?[...] → /mes-conges?[...] en préservant les paramètres.
// /demandes/[id] (page de détail d'une demande) reste inchangée.

import { redirect } from 'next/navigation';

export default async function DemandesRedirect({
  searchParams,
}: {
  searchParams: Promise<{ filtre?: string; annee?: string }>;
}) {
  const params = await searchParams;
  const qs = new URLSearchParams();
  if (params.filtre) qs.set('filtre', params.filtre);
  if (params.annee) qs.set('annee', params.annee);
  const query = qs.toString();
  redirect(query ? `/mes-conges?${query}` : '/mes-conges');
}
