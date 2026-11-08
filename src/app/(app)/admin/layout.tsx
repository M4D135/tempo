import { redirect } from 'next/navigation';
import { getSessionUser } from '@/server/auth';
import { checkAnyPermission } from '@/server/acl/engine';
import { ADMIN_SURFACE_PERMISSIONS } from '@/server/acl/permissions';

// Layout admin : uniquement le garde-fou de rôle. La navigation entre sections
// se fait depuis le hub /admin (vue d'ensemble) et chaque sous-page porte un
// bouton « ← Administration » pour y revenir. Pas de seconde colonne.

export default async function AdminLayout({ children }: { children: React.ReactNode }) {
  const user = await getSessionUser();
  if (!user) redirect('/login');
  if (!(await checkAnyPermission(user.id, ADMIN_SURFACE_PERMISSIONS))) redirect('/accueil');
  return <>{children}</>;
}
