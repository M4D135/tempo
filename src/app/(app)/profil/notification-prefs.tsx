'use client';

import { useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { Alert } from '@/components/ui';
import { updateNotificationPrefsAction } from './actions';

const PREFS: Array<{ key: 'notifyDecisions' | 'notifyApprovals' | 'notifyReminders'; label: string; help: string }> = [
  {
    key: 'notifyDecisions',
    label: 'Décisions sur mes demandes',
    help: 'Pré-validations, demandes de modification et annulations.',
  },
  {
    key: 'notifyApprovals',
    label: 'Demandes à pré-valider',
    help: 'Pour les responsables : nouvelles demandes et annulations à traiter.',
  },
  {
    key: 'notifyReminders',
    label: 'Rappels automatiques',
    help: 'Relances J+2/J+5 et informations de projection. Les alertes critiques restent actives.',
  },
];

export function NotificationPrefs({
  initial,
}: {
  initial: { notifyDecisions: boolean; notifyApprovals: boolean; notifyReminders: boolean };
}) {
  const router = useRouter();
  const [values, setValues] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const [, start] = useTransition();

  const toggle = (key: keyof typeof values) => {
    const next = { ...values, [key]: !values[key] };
    setValues(next);
    start(async () => {
      const res = await updateNotificationPrefsAction(next);
      if (!res.ok) {
        setValues(values); // retour arrière visuel
        setError(res.error);
      } else {
        setError(null);
        router.refresh();
      }
    });
  };

  return (
    <div className="space-y-1">
      {error && <Alert level="danger">{error}</Alert>}
      {PREFS.map((p) => (
        <label key={p.key} htmlFor={`pref-${p.key}`} className="flex items-start gap-3 py-2 cursor-pointer">
          <input
            id={`pref-${p.key}`}
            type="checkbox"
            checked={values[p.key]}
            onChange={() => toggle(p.key)}
            className="mt-1 h-4 w-4 rounded accent-[var(--primary)]"
          />
          <span>
            <span className="text-sm font-medium block">{p.label}</span>
            <span className="text-xs text-muted block">{p.help}</span>
          </span>
        </label>
      ))}
      <p className="text-xs text-faint pt-1">
        Les alertes essentielles (ajustement de solde, sécurité) restent toujours actives.
      </p>
    </div>
  );
}
