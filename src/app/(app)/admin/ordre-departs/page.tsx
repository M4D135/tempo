import type { Metadata } from 'next';
import Link from 'next/link';
import { randomUUID } from 'node:crypto';
import { Alert, Card, EmptyState, PageHeader } from '@/components/ui';
import { db } from '@/server/db';
import { requirePageAnyPermission } from '@/server/page-guards';
import { parseLeaveRules, subjectIsDefined } from '@/server/domain/leave-rules';
import { formatRangeFr } from '@/lib/dates';
import { listDepartureOrders } from '@/server/services/departure-orders';
import { CreateForm } from './create-form';

export const metadata: Metadata = { title: 'Ordre des départs' };

const statusLabels = {
  DRAFT: 'Brouillon',
  PUBLISHED: 'Publiée',
  ARCHIVED: 'Archivée',
} as const;

function formatDateTimeFr(value: Date | null, timeZone: string): string {
  if (!value) return '—';
  return new Intl.DateTimeFormat('fr-FR', { dateStyle: 'long', timeStyle: 'short', timeZone }).format(value);
}

export default async function DepartureOrdersPage() {
  const user = await requirePageAnyPermission(['departureorder.manage']);
  const organization = await db.organization.findUniqueOrThrow({ where: { id: user.organizationId } });
  const rules = parseLeaveRules(organization.settings);
  const defined = subjectIsDefined(rules, 'departureOrder');
  const teams = defined
    ? await db.team.findMany({
        where: { organizationId: user.organizationId, active: true },
        select: { id: true, name: true },
        orderBy: { name: 'asc' },
      })
    : [];
  const orders = await listDepartureOrders(user);
  const clientRequestId = randomUUID();

  return (
    <div className="space-y-5">
      <PageHeader backHref="/admin" backLabel="Administration" title="Ordre des départs" subtitle="Consigne une décision humaine et la date d’information individuelle déclarée. Tempo ne classe personne et n’envoie aucune information." />
      {!defined && (
        <Alert level="info">
          Le régime de l’ordre des départs n’est pas défini. <Link className="font-medium underline" href="/admin/regles-conges">Définissez-le dans Règles de congés applicables</Link> avant de créer une décision.
        </Alert>
      )}
      {defined && (
        <Card className="p-5 space-y-4">
          <h2 className="font-semibold">Nouvelle décision</h2>
          <CreateForm teams={teams} clientRequestId={clientRequestId} />
        </Card>
      )}
      <Card className="p-5 space-y-4">
        <h2 className="font-semibold">Décisions consignées</h2>
        {orders.length === 0 ? (
          <EmptyState title="Aucune décision" description="Aucune décision d’ordre des départs n’a encore été enregistrée pour cette organisation." />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-muted">
                  <th className="py-2 pr-4">Équipe</th>
                  <th className="py-2 pr-4">Période</th>
                  <th className="py-2 pr-4">Statut</th>
                  <th className="py-2 pr-4">Lignes</th>
                  <th className="py-2 pr-4">Publication</th>
                </tr>
              </thead>
              <tbody>
                {orders.map((order) => (
                  <tr key={order.id} className="border-t border-line">
                    <td className="py-2 pr-4">
                      <Link className="font-medium text-primary-ink hover:underline" href={`/admin/ordre-departs/${order.id}`}>{order.team.name}</Link>
                    </td>
                    <td className="py-2 pr-4">{formatRangeFr(order.periodStart, order.periodEnd)}</td>
                    <td className="py-2 pr-4">{statusLabels[order.status]}</td>
                    <td className="py-2 pr-4 tabular">{order.entryCount}</td>
                    <td className="py-2 pr-4">{formatDateTimeFr(order.publishedAt, organization.timezone)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
}
