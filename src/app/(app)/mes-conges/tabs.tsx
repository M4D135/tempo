'use client';

// Bascule entre les onglets « À venir » et « Historique » de Mes congés.
// Toutes les données sont passées en props (précalculées côté serveur) — pas
// de refetch, pas de flash. L'onglet choisi est persisté par cookie serveur.

import { useState } from 'react';
import { Segmented } from '@/components/ui';
import { savePref } from '@/lib/save-pref';

type Tab = 'upcoming' | 'history';

export interface MesCongesTabsProps {
  upcomingCount: number;
  historyCount: number;
  upcoming: React.ReactNode;
  history: React.ReactNode;
  /** Onglet initial lu du cookie côté serveur (sinon déduit des compteurs). */
  initialTab?: Tab;
}

export function MesCongesTabs({ upcomingCount, historyCount, upcoming, history, initialTab }: MesCongesTabsProps) {
  const [tab, setTab] = useState<Tab>(initialTab ?? (upcomingCount > 0 ? 'upcoming' : 'history'));

  return (
    <div className="space-y-5">
      <Segmented<Tab>
        value={tab}
        onChange={(t) => {
          setTab(t);
          void savePref('mes-conges:tab', t);
        }}
        options={[
          { value: 'upcoming', label: 'À venir', count: upcomingCount },
          { value: 'history', label: 'Historique', count: historyCount },
        ]}
      />
      {tab === 'upcoming' ? upcoming : history}
    </div>
  );
}
