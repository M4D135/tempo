import type { Metadata } from 'next';
import { PageHeader } from '@/components/ui';
import { requirePageAllPermissions } from '@/server/page-guards';
import { PLANNING_IMPORT_PERMISSIONS } from '@/server/services/planning-import';
import { PlanningImportWizard } from './planning-import-wizard';

export const metadata: Metadata = { title: 'Import du planning' };

export default async function PlanningImportPage() {
  // L'import crée des comptes (avec leur rôle) et des absences validées pour
  // toute l'organisation : mêmes droits que ces trois gestes faits à la main.
  await requirePageAllPermissions(PLANNING_IMPORT_PERMISSIONS);
  return (
    <div className="space-y-6">
      <PageHeader
        title="Import du planning (Excel)"
        subtitle="Reprise initiale : les personnes et les absences d’un planning en blocs mensuels, avec aperçu avant enregistrement."
        backHref="/admin"
        backLabel="Administration"
      />
      <PlanningImportWizard />
    </div>
  );
}
