import type { Metadata } from 'next';
import { PageHeader } from '@/components/ui';
import { UserImportWizard } from './user-import-wizard';
import { requirePageAllPermissions } from '@/server/page-guards';

export const metadata: Metadata = { title: 'Import utilisateurs' };

export default async function AdminUserImportPage() {
  // Le CSV peut attribuer des rôles système (dont ADMIN). L'import doit donc
  // être protégé par la même double permission que la gestion manuelle des
  // utilisateurs et de leurs rôles.
  await requirePageAllPermissions(['user.manage', 'role.manage']);
  return (
    <div className="space-y-6">
      <PageHeader
        title="Import utilisateurs"
        subtitle="Créez des comptes en lot à partir d’un fichier CSV, avec analyse et aperçu avant application."
        backHref="/admin"
        backLabel="Administration"
      />
      <p className="text-sm text-muted">Cet import crée des comptes utilisateurs. Il ne reprend pas les congés ni les soldes d’une feuille Excel. Depuis Excel, enregistrez la liste des personnes au format CSV avant de la charger.</p>
      <UserImportWizard />
    </div>
  );
}
