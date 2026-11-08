import type { Metadata } from 'next';
import { Users } from 'lucide-react';
import { requirePageUser } from '@/server/auth';
import { listMyHandoverInbox } from '@/server/services/handover';
import { Card, EmptyState, PageHeader } from '@/components/ui';
import { HandoverInboxCard } from './handover-inbox';

export const metadata: Metadata = { title: 'Mes relais' };

export default async function MyHandoversPage() {
  const actor = await requirePageUser();
  const { items, pendingTotal } = await listMyHandoverInbox(actor);
  const pending = items.filter((item) => item.canRespond);
  const remaining = items.filter((item) => !item.canRespond);
  return (
    <div className="max-w-3xl space-y-5">
      <PageHeader title="Mes relais" subtitle="Les collègues qui vous demandent d’assurer leur relais. Consultez leur passation, puis confirmez ou déclinez." />
      {items.length === 0 ? <Card><EmptyState icon={<Users className="h-7 w-7 text-faint" aria-hidden />}
        title="Aucun relais demandé" description="Les sollicitations qui vous sont adressées apparaîtront ici. Choisir votre nom dans une demande ne vaut jamais votre accord." /></Card> : <>
        <h2 className="text-sm font-semibold text-muted">{pendingTotal} réponse{pendingTotal > 1 ? 's' : ''} attendue{pendingTotal > 1 ? 's' : ''}</h2>
        {pending.map((item) => <HandoverInboxCard key={`${item.id}:${item.version}`} item={item} />)}
        {pendingTotal > pending.length && <p className="text-sm text-muted">{pending.length} sollicitations affichées sur {pendingTotal}. Les suivantes apparaîtront au fur et à mesure de vos réponses.</p>}
        {remaining.length > 0 && <>
          <h2 className="pt-3 text-sm font-semibold text-muted">Autres sollicitations récentes</h2>
          {remaining.map((item) => <HandoverInboxCard key={`${item.id}:${item.version}`} item={item} />)}
        </>}
        {remaining.length > 0 && <p className="text-xs text-muted">L’historique affiche les sollicitations récentes. Les réponses encore attendues restent prioritaires.</p>}
      </>}
    </div>
  );
}
