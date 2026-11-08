import { requirePageUser } from '@/server/auth';
import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { getEffectivePermissions } from '@/server/acl/engine';
import { scopeForCalendarPermissions } from '@/lib/calendar-scope';
import { todayISO } from '@/lib/dates';
import { PageHeader } from '@/components/ui';
import { ExcelComparison } from './excel-comparison';

export const metadata: Metadata = { title: 'Vérification d’un ancien planning Excel' };

export default async function ExcelComparisonPage() {
  const actor = await requirePageUser();
  const permissions = await getEffectivePermissions(actor.id);
  const scope = scopeForCalendarPermissions(permissions);
  if (!permissions.has('export.all') || scope === 'OWN') redirect('/admin');
  return <div className="space-y-5">
    <PageHeader title="Vérifier un ancien planning Excel" subtitle="Une vérification ponctuelle des absences avant d’archiver votre ancienne feuille. Aucun congé ni solde n’est importé." backHref="/admin" backLabel="Administration" />
    <ExcelComparison today={todayISO(actor.timezone)} />
  </div>;
}
