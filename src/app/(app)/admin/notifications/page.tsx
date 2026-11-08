import type { Metadata } from 'next';
import Link from 'next/link';
import { getEmailOutboxStatus } from '@/server/services/email-outbox';
import { Alert, Card, PageHeader, Stat } from '@/components/ui';
import { requirePagePermission } from '@/server/page-guards';

export const metadata: Metadata = { title: 'Livraison des notifications' };
const STATUS_LABELS: Record<string, string> = {
  PENDING: 'À envoyer', PROCESSING: 'En cours', SENT: 'Remis au serveur email',
  SKIPPED: 'Non envoyés', EXPIRED: 'Expirés', FAILED: 'En échec',
};
const ERROR_LABELS: Record<string, string> = {
  smtp_not_configured: 'Envoi email désactivé', expired: 'Délai de livraison dépassé',
  attempts_exhausted: 'Nombre maximal de tentatives atteint', delivery_failed: 'Le serveur email n’a pas accepté la livraison',
  recipient_or_event_inactive: 'Événement dépassé ou destinataire non éligible',
};

export default async function NotificationsStatusPage() {
  const user = await requirePagePermission('user.manage');
  const state = await getEmailOutboxStatus(user.organizationId);
  const counts = new Map<string, number>(state.counts.map((row) => [row.status, row.count]));
  return (
    <div className="space-y-6">
      <PageHeader title="Livraison des notifications" subtitle="Suivi des événements email conservés pour votre organisation." backHref="/admin" backLabel="Administration" />
      <Alert level={state.smtpConfigured ? 'info' : 'warning'}>
        {state.smtpConfigured
          ? 'L’envoi email est configuré. Les livraisons en attente sont traitées automatiquement ; les échecs temporaires sont réessayés.'
          : 'L’envoi email n’est pas configuré. Les notifications restent disponibles dans Tempo. Les anciens emails ne seront pas envoyés en bloc lors de l’activation.'}
      </Alert>
      <div className="grid grid-cols-2 lg:grid-cols-3 gap-3">
        {Object.entries(STATUS_LABELS).map(([status, label]) => (
          <Card key={status}><Stat label={label} value={String(counts.get(status) ?? 0)} /></Card>
        ))}
      </div>
      <section aria-labelledby="delivery-events" className="space-y-3">
        <h2 id="delivery-events" className="font-semibold">Derniers événements de livraison</h2>
        {state.latestErrors.length ? (
          <Card className="divide-y divide-line">
            {state.latestErrors.map((event, index) => <div key={index} className="p-4 flex flex-wrap justify-between gap-2 text-sm">
              <span>{ERROR_LABELS[event.lastErrorCode ?? ''] ?? 'Livraison non aboutie'}</span>
              <span className="text-muted">{event.attempts} tentative(s) · {new Intl.DateTimeFormat('fr-FR', { dateStyle: 'short', timeStyle: 'short', timeZone: user.timezone }).format(event.updatedAt)}</span>
            </div>)}
          </Card>
        ) : <p className="text-sm text-muted">Aucun échec ni envoi ignoré enregistré.</p>}
      </section>
      <p className="text-sm text-muted">Les messages dépassés expirent après 24 heures. Le statut de remise confirme l’acceptation par le serveur email, sans garantir la lecture ni l’arrivée dans la boîte de réception.</p>
      <Link href="/admin/notifications" className="text-sm text-primary-ink underline">Actualiser le suivi</Link>
    </div>
  );
}
