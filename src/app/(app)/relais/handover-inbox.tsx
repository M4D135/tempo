'use client';

import { useState, useTransition } from 'react';
import { Alert, Button, Card } from '@/components/ui';
import { HandoverState } from '@/components/handover-state';
import { formatMediumFr } from '@/lib/dates';
import type { MyHandover } from '@/server/services/handover';
import { respondHandoverAction } from './actions';

const dateTime = new Intl.DateTimeFormat('fr-FR', { timeZone: 'Europe/Paris', dateStyle: 'medium', timeStyle: 'short' });
const parts = { FULL: 'journée complète', MORNING: 'matin', AFTERNOON: 'après-midi' };

export function HandoverInboxCard({ item }: { item: MyHandover }) {
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  function reply(response: 'ACCEPTED' | 'DECLINED') {
    setError(null);
    start(async () => {
      try {
        const result = await respondHandoverAction({ id: item.id, version: item.version, response });
        if (!result.ok) setError(result.error);
      } catch {
        setError('La connexion a été interrompue. Actualisez la page pour vérifier votre réponse avant de réessayer.');
      }
    });
  }

  return (
    <Card id={item.id} className="space-y-4 scroll-mt-24">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <h2 className="font-semibold">Relais pour {item.colleagueName}</h2>
        <HandoverState status={item.status} />
      </div>
      <dl className="grid grid-cols-2 gap-3 text-sm">
        <div><dt className="text-xs text-muted">Début</dt><dd className="font-medium">{formatMediumFr(item.startDate)} · {parts[item.startPart]}</dd></div>
        <div><dt className="text-xs text-muted">Fin</dt><dd className="font-medium">{formatMediumFr(item.endDate)} · {parts[item.endPart]}</dd></div>
      </dl>
      {item.handoverNote ? <div className="rounded-control bg-sunken/60 p-3.5 text-sm">
        <p className="mb-1 text-xs font-medium text-muted">Note de passation partagée</p>
        <p className="whitespace-pre-line">{item.handoverNote}</p>
      </div> : item.status !== 'INVALIDATED' && <p className="text-sm text-muted">Aucune note de passation partagée.</p>}
      {item.isPast && <p className="text-sm text-muted">Cette période est terminée. Il n’est plus possible de répondre.</p>}
      {item.status === 'INVALIDATED' && <p className="text-sm text-muted">Cette sollicitation n’est plus valable. Une nouvelle confirmation sera nécessaire si votre collègue vous sollicite à nouveau.</p>}
      {item.canRespond && <>
        <p className="text-sm text-muted">Confirmez uniquement si vous pouvez assurer ce relais sur les dates indiquées. Votre réponse concerne la passation ; elle ne décide pas du congé.</p>
        <div className="flex flex-wrap gap-2">
          <Button loading={pending} onClick={() => reply('ACCEPTED')}>Je confirme le relais</Button>
          <Button variant="secondary" disabled={pending} onClick={() => reply('DECLINED')}>Je ne peux pas assurer ce relais</Button>
        </div>
      </>}
      {error && <Alert level="danger">{error}</Alert>}
      <p className="text-xs text-muted">Sollicitation reçue le {dateTime.format(new Date(item.requestedAt))}
        {item.respondedAt && <> · Réponse enregistrée le {dateTime.format(new Date(item.respondedAt))}</>}
      </p>
    </Card>
  );
}
