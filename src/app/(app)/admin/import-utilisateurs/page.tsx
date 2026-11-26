import type { Metadata } from 'next';
import { PageHeader } from '@/components/ui';
import { UserImportWizard } from './user-import-wizard';
import { requirePageAllPermissions } from '@/server/page-guards';

export const metadata: Metadata = { title: 'Import utilisateurs' };

export default async function AdminUserImportPage() {
  // Le fichier peut attribuer des rôles système (dont ADMIN). L'import doit donc
  // être protégé par la même double permission que la gestion manuelle des
  // utilisateurs et de leurs rôles.
  await requirePageAllPermissions(['user.manage', 'role.manage']);
  return (
    <div className="space-y-6">
      <PageHeader
        title="Import utilisateurs"
        subtitle="Créez des comptes en lot à partir d’un classeur Excel, avec analyse et aperçu avant application."
        backHref="/admin"
        backLabel="Administration"
      />
      <p className="text-sm text-muted">Cet import crée des comptes utilisateurs à partir d’une liste de personnes au format Excel (.xlsx) ; un fichier .csv est aussi accepté. Pour reprendre les absences d’un planning Excel, utilisez l’import du planning ; aucun import ne reprend les soldes.</p>
      <UserImportWizard />
    </div>
  );
}
