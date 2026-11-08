'use client';

import { useRouter, useSearchParams } from 'next/navigation';
import { useTransition } from 'react';
import { Button } from '@/components/ui';

export function CalendarPeopleFilter({ count, total }: { count: number; total: number }) {
  const params = useSearchParams();
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  return (
    <form
      className="flex flex-wrap items-end gap-3 print:hidden"
      onSubmit={(event) => {
        event.preventDefault();
        const data = new FormData(event.currentTarget);
        const next = new URLSearchParams(params.toString());
        const search = String(data.get('recherche') ?? '').trim();
        if (search) next.set('recherche', search);
        else next.delete('recherche');
        if (data.get('filtre_nv')) next.set('filtre_nv', '1');
        else next.delete('filtre_nv');
        startTransition(() => router.push(`/calendrier?${next}`));
      }}
    >
      <label className="space-y-1 text-xs font-medium">
        <span className="block">Rechercher un collaborateur</span>
        <input
          key={params.get('recherche') ?? ''}
          name="recherche"
          type="search"
          maxLength={120}
          defaultValue={params.get('recherche') ?? ''}
          className="h-9 w-full rounded-control border border-line bg-raised px-3 text-sm sm:w-60"
        />
      </label>
      <label className="flex min-h-9 items-center gap-2 text-sm">
        <input
          key={params.get('filtre_nv') ?? ''}
          name="filtre_nv"
          type="checkbox"
          defaultChecked={params.get('filtre_nv') === '1'}
          className="accent-[var(--primary)]"
        />
        Personnes avec demandes NV
      </label>
      <Button type="submit" size="sm" loading={pending}>Filtrer</Button>
      <span className="pb-2 text-xs text-muted" role="status">{count} personne(s) sur {total}</span>
    </form>
  );
}
