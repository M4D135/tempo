import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { Alert, Card, PageHeader } from '@/components/ui';
import { requirePageAnyPermission } from '@/server/page-guards';
import { personDisplayName } from '@/server/domain/person-name';
import { DomainError } from '@/server/services/errors';
import { getDepartureOrder, listEligibleRequests } from '@/server/services/departure-orders';
import { formatRangeFr } from '@/lib/dates';
import { db } from '@/server/db';
import { OrderForms } from './order-forms';

export const metadata: Metadata = { title: 'Décision d’ordre des départs' };

const statusLabels = {
  DRAFT: 'Brouillon',
  PUBLISHED: 'Publiée',
  ARCHIVED: 'Archivée',
} as const;

function displayName(person: { firstName: string; lastName: string; displayName: string | null }): string {
  return person.displayName ?? personDisplayName(person.firstName, person.lastName);
}

function formatDateTimeFr(value: Date | null, timeZone: string): string {
  if (!value) return '—';
  return new Intl.DateTimeFormat('fr-FR', { dateStyle: 'long', timeStyle: 'short', timeZone }).format(value);
}

export default async function DepartureOrderDetailPage({ params }: { params: Promise<{ orderId: string }> }) {
  const { orderId } = await params;
  const user = await requirePageAnyPermission(['departureorder.manage']);
  let order;
  try {
    order = await getDepartureOrder(user, orderId);
  } catch (error) {
    if (error instanceof DomainError && error.status === 404) notFound();
    throw error;
  }

  const organization = await db.organization.findUniqueOrThrow({ where: { id: user.organizationId }, select: { timezone: true } });
  const eligible = order.status === 'DRAFT' ? await listEligibleRequests(user, orderId) : [];
  const orderView = {
    id: order.id,
    status: order.status,
    version: order.version,
    periodStart: order.periodStart,
    periodEnd: order.periodEnd,
    criteria: order.criteria,
    consultationReference: order.consultationReference,
    publishedAt: order.publishedAt?.toISOString() ?? null,
    entries: order.entries.map((entry) => ({
      id: entry.id,
      leaveRequestId: entry.leaveRequestId,
      position: entry.position,
      informedOn: entry.informedOn,
      informedByName: entry.informedBy ? displayName(entry.informedBy) : null,
      informedRecordedAt: entry.informedRecordedAt?.toISOString() ?? null,
      person: displayName(entry.leaveRequest.user),
      leaveType: entry.leaveRequest.leaveType.label,
      requestStart: entry.leaveRequest.startDate,
      requestEnd: entry.leaveRequest.endDate,
      requestStatus: entry.leaveRequest.status,
    })),
  };
  const eligibleView = eligible.map((request) => ({
    id: request.id,
    person: request.person,
    startDate: request.startDate,
    endDate: request.endDate,
    type: request.type,
  }));

  return (
    <div className="space-y-5">
      <PageHeader backHref="/admin/ordre-departs" backLabel="Ordre des départs" title="Décision d’ordre des départs" subtitle="Tempo n’envoie aucune information et ne classe personne. La décision et sa communication relèvent de l’organisation." />
      <Alert level="info">
        L’information individuelle est une déclaration de l’employeur. Tempo ne conserve aucune preuve de réception.
      </Alert>
      <Card className="p-5 space-y-3">
        <h2 className="font-semibold">Décision</h2>
        <p className="text-sm text-muted">Période : <strong className="text-fg">{formatRangeFr(order.periodStart, order.periodEnd)}</strong></p>
        <p className="text-sm text-muted">Statut : <strong className="text-fg">{statusLabels[order.status]}</strong></p>
        <p className="text-sm text-muted">Critères : <strong className="text-fg">{order.criteria}</strong></p>
        {order.consultationReference && <p className="text-sm text-muted">Référence : <strong className="text-fg">{order.consultationReference}</strong></p>}
        <p className="text-sm text-muted">Publication : <strong className="text-fg">{formatDateTimeFr(order.publishedAt, organization.timezone)}</strong></p>
      </Card>
      <OrderForms order={orderView} eligibleRequests={eligibleView} />
    </div>
  );
}
