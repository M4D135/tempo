import type { Metadata } from 'next';
import { db } from '@/server/db';
import { PageHeader } from '@/components/ui';
import { listSites } from '@/server/services/sites';
import { SitesManager } from './sites-manager';
import { requirePagePermission } from '@/server/page-guards';

export const metadata: Metadata = { title: 'Sites & agences' };

export default async function AdminSitesPage() {
  const admin = await requirePagePermission('team.manage');
  const [sites, calendars] = await Promise.all([
    listSites(admin.organizationId),
    db.holidayCalendar.findMany({
      where: { organizationId: admin.organizationId },
      orderBy: { name: 'asc' },
      select: { id: true, name: true },
    }),
  ]);

  return (
    <div className="space-y-5">
      <PageHeader
        backHref="/admin"
        backLabel="Administration"
        title="Sites & agences"
        subtitle="Sites de l’entreprise : adresses, coordonnées pour la carte et calendrier de jours fériés propre à chaque site."
      />
      <SitesManager
        sites={sites}
        calendars={calendars.map((calendar) => ({ id: calendar.id, label: calendar.name }))}
      />
    </div>
  );
}
