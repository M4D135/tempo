'use client';

// Éditeur de surcharges individuelles : Hérité / Autoriser / Refuser pour
// chaque permission du catalogue. Le refus explicite l'emporte sur les rôles.

import { useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { CircleCheck, Minus, ShieldCheck, ShieldX } from 'lucide-react';
import { Alert, Card, Pill, cn } from '@/components/ui';
import type { UserPermissionRow } from '@/server/services/user-permissions';
import { setUserPermissionOverrideAction } from './actions';

type Group = { domain: string; rows: UserPermissionRow[] };

function StateToggle({
  row,
  disabled,
  onSelect,
}: {
  row: UserPermissionRow;
  disabled: boolean;
  onSelect: (effect: 'ALLOW' | 'DENY' | null) => void;
}) {
  const options: Array<{ value: 'ALLOW' | 'DENY' | null; label: string; title: string }> = [
    { value: null, label: 'Hérité', title: 'Suivre les rôles du compte' },
    { value: 'ALLOW', label: 'Autoriser', title: 'Accorder à ce compte, rôles ou non' },
    { value: 'DENY', label: 'Refuser', title: 'Retirer à ce compte, quels que soient ses rôles' },
  ];
  return (
    <div
      role="group"
      aria-label={`Surcharge pour ${row.description}`}
      className="inline-flex rounded-control border border-line overflow-hidden shrink-0"
    >
      {options.map((option) => {
        const active = row.override === option.value;
        return (
          <button
            key={option.label}
            type="button"
            aria-pressed={active}
            title={option.title}
            disabled={disabled}
            onClick={() => onSelect(option.value)}
            className={cn(
              'h-8 px-2.5 text-xs font-medium transition-colors',
              'border-r border-line last:border-r-0',
              active
                ? option.value === 'DENY'
                  ? 'bg-danger-soft text-danger'
                  : option.value === 'ALLOW'
                    ? 'bg-success-soft text-success'
                    : 'bg-sunken text-fg'
                : 'bg-raised text-muted hover:bg-sunken/60',
              disabled && 'opacity-50 pointer-events-none',
            )}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}

export function PermissionOverridesEditor({
  userId,
  groups,
  overrideCount,
}: {
  userId: string;
  groups: Group[];
  overrideCount: number;
}) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const [search, setSearch] = useState('');

  const select = (permission: string, effect: 'ALLOW' | 'DENY' | null) =>
    start(async () => {
      const result = await setUserPermissionOverrideAction(userId, permission, effect);
      if (result.ok) {
        setError(null);
        router.refresh();
      } else {
        setError(result.error ?? 'Modification impossible.');
      }
    });

  const query = search.trim().toLowerCase();
  const visibleGroups = groups
    .map((group) => ({
      ...group,
      rows: group.rows.filter((row) => !query
        || row.description.toLowerCase().includes(query)
        || row.permission.toLowerCase().includes(query)),
    }))
    .filter((group) => group.rows.length > 0);

  return (
    <div className="space-y-4">
      {error && <Alert level="danger">{error}</Alert>}

      <div className="flex flex-wrap items-center gap-3">
        <input
          type="search"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          placeholder="Filtrer les fonctionnalités…"
          aria-label="Filtrer les fonctionnalités"
          className="h-10 px-3.5 rounded-control border border-line bg-raised text-fg placeholder:text-faint flex-1 min-w-52"
        />
        <Pill tone={overrideCount > 0 ? 'info' : 'neutral'}>
          {overrideCount} surcharge{overrideCount > 1 ? 's' : ''} individuelle{overrideCount > 1 ? 's' : ''}
        </Pill>
      </div>

      <Alert level="info">
        <p className="text-sm">
          <strong>Hérité</strong> suit les rôles du compte. <strong>Autoriser</strong> accorde la
          fonctionnalité à ce compte seul ; <strong>Refuser</strong> la lui retire quels que soient
          ses rôles — comme une entrée de refus Active Directory. Les équipes restent toujours
          cloisonnées à l’organisation.
        </p>
      </Alert>

      {visibleGroups.map((group) => (
        <Card key={group.domain} padded={false} className="overflow-hidden">
          <h2 className="border-b border-line bg-sunken/30 px-4 py-2.5 text-sm font-semibold">
            {group.domain}
          </h2>
          <ul className="divide-y divide-line">
            {group.rows.map((row) => (
              <li key={row.permission} className="flex flex-wrap items-center gap-3 px-4 py-2.5">
                <div className="flex-1 min-w-56">
                  <p className="text-sm font-medium leading-snug">{row.description}</p>
                  <p className="text-xs text-muted font-mono">{row.permission}</p>
                </div>
                {row.override === null && (
                  <Pill tone={row.effective ? 'success' : 'neutral'}>
                    {row.effective ? <CircleCheck className="h-3 w-3" aria-hidden /> : <Minus className="h-3 w-3" aria-hidden />}
                    {row.effective ? 'Accordé par rôle' : 'Non accordé'}
                  </Pill>
                )}
                {row.override === 'ALLOW' && (
                  <Pill tone="success"><ShieldCheck className="h-3 w-3" aria-hidden /> Autorisé pour ce compte</Pill>
                )}
                {row.override === 'DENY' && (
                  <Pill tone="danger"><ShieldX className="h-3 w-3" aria-hidden /> Refusé pour ce compte</Pill>
                )}
                <StateToggle row={row} disabled={pending} onSelect={(effect) => select(row.permission, effect)} />
              </li>
            ))}
          </ul>
        </Card>
      ))}
      {visibleGroups.length === 0 && (
        <Card className="p-6 text-center text-sm text-muted">Aucune fonctionnalité ne correspond.</Card>
      )}
    </div>
  );
}
