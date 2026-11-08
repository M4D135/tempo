'use client';

import { useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { UsersRound } from 'lucide-react';
import { savePref } from '@/lib/save-pref';

export function DashboardTeamPicker({
  teams,
  activeTeamId,
  allowAll,
  month,
}: {
  teams: Array<{ id: string; name: string }>;
  activeTeamId: string | null;
  allowAll: boolean;
  month: string;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [value, setValue] = useState(activeTeamId ?? (allowAll ? 'toutes' : teams[0]?.id ?? ''));

  function change(next: string) {
    setValue(next);
    startTransition(async () => {
      await savePref('cal:equipe', next, month);
      router.refresh();
    });
  }

  return (
    <label className="flex h-9 min-w-0 items-center gap-2 rounded-control border border-line bg-raised px-2.5">
      <UsersRound className="h-4 w-4 shrink-0 text-primary-ink" aria-hidden />
      <span className="sr-only">Équipe affichée sur l’accueil</span>
      <select
        value={value}
        onChange={(event) => change(event.target.value)}
        disabled={pending}
        className="min-w-0 max-w-52 cursor-pointer bg-transparent text-sm font-semibold text-fg outline-none disabled:opacity-60"
      >
        {teams.map((team) => (
          <option key={team.id} value={team.id}>{team.name}</option>
        ))}
        {allowAll && <option value="toutes">Toutes les équipes</option>}
        {!allowAll && teams.length === 0 && <option value="">Moi uniquement</option>}
      </select>
    </label>
  );
}
