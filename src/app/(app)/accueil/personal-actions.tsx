import Link from 'next/link';
import { ArrowRight, Handshake, PencilLine } from 'lucide-react';
import { Card } from '@/components/ui';
import { formatRangeFr } from '@/lib/dates';
import type { PersonalActionsData } from '@/server/services/personal-actions';

export function PersonalActions({ data }: { data: PersonalActionsData }) {
  const total = data.changesTotal + data.handovers.total;
  if (!total) return null;
  const changeRow = (item: PersonalActionsData['changes'][number]) => <li key={item.id}>
    <Link href={`/demandes/${item.id}`} className="group flex min-h-11 items-center justify-between gap-3 py-2">
      <span className="min-w-0">
        <span className="block text-sm font-medium first-letter:uppercase">{formatRangeFr(item.startDate, item.endDate)}</span>
        <span className="text-xs text-muted group-hover:text-primary-ink">{data.canEdit ? 'Revoir les modifications demandées et resoumettre' : 'Consulter les modifications demandées'}</span>
      </span>
      <ArrowRight className="h-4 w-4 shrink-0 text-primary-ink" aria-hidden />
    </Link>
  </li>;
  return (
    <Card aria-label="À faire" className="border-warning/35 bg-warning-soft/20 p-5">
      <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-base font-semibold">À faire</h2>
        <p className="text-sm text-muted">{total} action{total > 1 ? 's' : ''} attend{total > 1 ? 'ent' : ''} votre réponse</p>
      </div>
      <div className="grid gap-3 md:grid-cols-2">
        {data.changesTotal > 0 && <div className="min-w-0 rounded-control border border-line bg-raised p-4">
          <h3 className="mb-2 flex items-center gap-2 text-sm font-semibold">
            <PencilLine className="h-4 w-4 shrink-0 text-warning" aria-hidden />
            {data.changesTotal} demande{data.changesTotal > 1 ? 's' : ''} à revoir
          </h3>
          <ul className="divide-y divide-line">
            {data.changes.slice(0, 3).map(changeRow)}
          </ul>
          {data.changes.length > 3 && <details className="mt-2">
            <summary className="cursor-pointer py-2 text-sm font-medium text-primary-ink">Voir les {data.changes.length - 3} autres demandes à revoir</summary>
            <ul className="divide-y divide-line">{data.changes.slice(3).map(changeRow)}</ul>
          </details>}
        </div>}
        {data.handovers.total > 0 && <div className="min-w-0 rounded-control border border-line bg-raised p-4">
          <h3 className="mb-2 flex items-center gap-2 text-sm font-semibold">
            <Handshake className="h-4 w-4 shrink-0 text-warning" aria-hidden />
            {data.handovers.total} relais à confirmer
          </h3>
          <ul className="divide-y divide-line">
            {data.handovers.items.map((item) => <li key={item.id}>
              <Link href={`/relais#${item.id}`} className="group flex min-h-11 items-center justify-between gap-3 py-2">
                <span className="min-w-0">
                  <span className="block break-words text-sm font-medium">{item.colleagueName}</span>
                  <span className="block text-xs text-muted first-letter:uppercase">{formatRangeFr(item.startDate, item.endDate)}</span>
                  <span className="text-xs text-muted group-hover:text-primary-ink">Lire la passation et répondre</span>
                </span>
                <ArrowRight className="h-4 w-4 shrink-0 text-primary-ink" aria-hidden />
              </Link>
            </li>)}
          </ul>
          {data.handovers.total > data.handovers.items.length && <Link href="/relais" className="mt-2 inline-flex text-sm font-medium text-primary-ink hover:underline">Voir tous les relais en attente</Link>}
        </div>}
      </div>
    </Card>
  );
}
