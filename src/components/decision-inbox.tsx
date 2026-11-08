'use client';

import { useState } from 'react';
import Link from 'next/link';
import { ArrowRight, CheckSquare, Clock, Scale, Scissors, Undo2 } from 'lucide-react';
import { Avatar, Button, Card, EmptyState, cn } from '@/components/ui';
import { formatDaysFr, formatMediumFr, formatRangeFr } from '@/lib/dates';
import { DECISION_KIND_LABELS, filterDecisions, type DecisionKind } from '@/server/domain/decision-inbox';
import type { DecisionInboxData } from '@/server/services/decision-inbox';

const icons = { leave: CheckSquare, cancellation: Undo2, shortening: Scissors, balance: Scale };
const kinds: DecisionKind[] = ['leave', 'cancellation', 'shortening', 'balance'];

export function DecisionInbox({ data }: { data: DecisionInboxData }) {
  const [kind, setKind] = useState<DecisionKind | 'all'>('all');
  const [urgentOnly, setUrgentOnly] = useState(false);
  const visible = filterDecisions(data.items, kind, urgentOnly);
  const filtered = kind !== 'all' || urgentOnly;
  if (data.total === 0) return <Card><EmptyState icon={<CheckSquare className="h-7 w-7 text-success" aria-hidden />}
    title="Aucune décision en attente" description="Les demandes d’absence, annulations, raccourcissements et corrections de solde que vous pouvez traiter apparaîtront ici." /></Card>;

  return (
    <section className="space-y-3" aria-label="File de décisions">
      <div className="flex flex-col gap-3 rounded-card border border-line bg-raised p-4 sm:flex-row sm:items-end sm:justify-between">
        <label className="min-w-0 space-y-1.5 text-sm">
          <span className="block font-medium">Type de décision</span>
          <select value={kind} onChange={(event) => setKind(event.target.value as DecisionKind | 'all')} className="h-10 w-full rounded-control border border-line bg-raised px-3 sm:min-w-60">
            <option value="all">Toutes les décisions ({data.total})</option>
            {kinds.map((value) => <option key={value} value={value}>{DECISION_KIND_LABELS[value]} ({data.counts[value]})</option>)}
          </select>
        </label>
        <label className="inline-flex min-h-10 cursor-pointer items-center gap-2.5 text-sm">
          <input type="checkbox" checked={urgentOnly} onChange={(event) => setUrgentOnly(event.target.checked)} className="h-4 w-4 accent-primary" />
          À traiter rapidement ({data.urgent})
        </label>
      </div>
      <div className="space-y-1 px-0.5">
        <p className="text-sm font-medium" role="status">{filtered ? `${visible.length} sur ${data.total}` : data.total} décision{visible.length > 1 ? 's' : ''} affichée{visible.length > 1 ? 's' : ''}</p>
        <p className="text-xs text-muted">En cours, dans les 7 jours, à régulariser, puis plus tard. À date égale, les demandes les plus anciennes passent d’abord.</p>
      </div>
      {visible.length === 0 ? <Card><EmptyState title="Aucune décision pour ces filtres" description="Les autres demandes restent disponibles dans la file."
        action={<Button variant="secondary" onClick={() => { setKind('all'); setUrgentOnly(false); }}>Afficher toutes les décisions</Button>} /></Card>
        : <Card padded={false} className="divide-y divide-line">
          {visible.map((item) => {
            const Icon = icons[item.kind];
            return <Link key={item.id} href={item.href} data-decision-id={item.id} className="group flex min-w-0 items-start gap-3 px-4 py-4 hover:bg-sunken/50 sm:items-center sm:gap-4 sm:px-5">
              <Avatar {...item.person} size="md" />
              <div className="min-w-0 flex-1 space-y-1.5">
                <p className="font-medium leading-snug group-hover:text-primary-ink break-words">{item.person.name}{item.delegated && <span className="text-sm font-normal text-muted"> · par délégation</span>}</p>
                <div className="flex flex-wrap items-center gap-2">
                  <span className="inline-flex items-center gap-1.5 rounded-full bg-sunken px-2.5 py-1 text-xs font-medium"><Icon className="h-3.5 w-3.5" aria-hidden />{DECISION_KIND_LABELS[item.kind]}</span>
                  {item.urgency.label && <span className={cn('inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-xs font-medium', item.urgency.priority === 'current' ? 'bg-danger-soft text-danger' : item.urgency.priority === 'soon' ? 'bg-warning-soft text-warning' : 'bg-info-soft text-info')}>
                    <Clock className="h-3 w-3" aria-hidden />{item.urgency.label}</span>}
                </div>
                <p className="text-sm text-muted break-words">{item.kind === 'balance' ? `Effet au ${formatMediumFr(item.date)}` : formatRangeFr(item.date, item.endDate ?? item.date)}{' · '}{item.leaveTypeLabel}{' · '}
                  {item.kind === 'balance' ? `${item.quantity > 0 ? '+' : ''}${item.quantity.toLocaleString('fr-FR')} j` : formatDaysFr(item.quantity)}</p>
              </div>
              <ArrowRight className="mt-1 h-4 w-4 shrink-0 text-muted group-hover:text-primary-ink" aria-hidden />
            </Link>;
          })}
        </Card>}
    </section>
  );
}
