'use client';

import { Alert, Button, Card } from '@/components/ui';
import { useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { upsertSensitivePeriodAction } from '@/app/(app)/admin/actions';
import type { AdminResult } from '@/app/(app)/admin/actions';

type SerializedPeriod = {
  id: string;
  title: string;
  description: string;
  startDate: string;
  endDate: string;
  mode: 'OFF' | 'WARN' | 'BLOCK';
  active: boolean;
  teamIds: string[];
  teamNames: string[];
};

type TeamOption = { id: string; name: string };

type Props = {
  periods: SerializedPeriod[];
  teams: TeamOption[];
};

export function PeriodManager({ periods, teams }: Props) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [editing, setEditing] = useState<SerializedPeriod | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  const [form, setForm] = useState({
    title: '',
    description: '',
    startDate: '',
    endDate: '',
    mode: 'WARN' as 'OFF' | 'WARN' | 'BLOCK',
    active: true,
    teamIds: [] as string[],
  });

  const openCreate = () => {
    setEditing(null);
    setForm({
      title: '',
      description: '',
      startDate: '',
      endDate: '',
      mode: 'WARN',
      active: true,
      teamIds: [],
    });
    setError(null);
    setSuccess(null);
  };

  const openEdit = (period: SerializedPeriod) => {
    setEditing(period);
    setForm({
      title: period.title,
      description: period.description,
      startDate: period.startDate,
      endDate: period.endDate,
      mode: period.mode,
      active: period.active,
      teamIds: period.teamIds,
    });
    setError(null);
    setSuccess(null);
  };

  const handleTeamToggle = (teamId: string) => {
    setForm((prev) => ({
      ...prev,
      teamIds: prev.teamIds.includes(teamId)
        ? prev.teamIds.filter((id) => id !== teamId)
        : [...prev.teamIds, teamId],
    }));
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSuccess(null);

    startTransition(async () => {
      const result: AdminResult = await upsertSensitivePeriodAction(
        editing?.id ?? null,
        {
          title: form.title.trim(),
          description: form.description.trim() || undefined,
          startDate: form.startDate,
          endDate: form.endDate,
          mode: form.mode,
          active: form.active,
          teamIds: form.teamIds,
        }
      );

      if (result.ok) {
        setSuccess(result.message ?? 'Période sensible enregistrée avec succès.');
        router.refresh();
      } else {
        setError(result.error);
      }
    });
  };

  return (
    <>
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <Button variant="primary" size="sm" onClick={openCreate}>
          Nouvelle période sensible
        </Button>
        {periods.map((item) => (
          <button
            key={item.id}
            type="button"
            onClick={() => openEdit(item)}
            aria-pressed={editing?.id === item.id}
            className={`h-8 px-3 rounded-full text-sm font-medium inline-flex items-center ${editing?.id === item.id ? 'bg-primary-soft text-primary-ink' : 'text-muted hover:bg-sunken'}`}
          >
            {item.title}
          </button>
        ))}
      </div>

      {error && <Alert level="danger">{error}</Alert>}
      {success && <Alert level="success">{success}</Alert>}

      <Card padded className="mt-4">
        <h3 className="mb-4 text-sm font-medium text-fg">
          {editing ? 'Modifier la période sensible' : 'Nouvelle période sensible'}
        </h3>
        <form onSubmit={handleSubmit} className="grid gap-4">
          <div className="grid gap-1.5">
            <label htmlFor="period-title" className="block text-sm font-medium">Titre</label>
            <input
              id="period-title"
              className="w-full h-11 px-3.5 rounded-control border border-line bg-raised text-fg"
              value={form.title}
              onChange={(e) => setForm({ ...form, title: e.target.value })}
              required
            />
          </div>

          <div className="grid gap-1.5">
            <label htmlFor="period-description" className="block text-sm font-medium">Description</label>
            <textarea
              id="period-description"
              className="w-full h-24 px-3.5 py-2.5 rounded-control border border-line bg-raised text-fg"
              value={form.description}
              onChange={(e) => setForm({ ...form, description: e.target.value })}
              placeholder="Optionnel"
            />
          </div>

          <div className="grid grid-cols-2 gap-4">
            <div className="grid gap-1.5">
              <label htmlFor="period-start" className="block text-sm font-medium">Début</label>
              <input
                id="period-start"
                type="date"
                className="w-full h-11 px-3.5 rounded-control border border-line bg-raised text-fg"
                value={form.startDate}
                onChange={(e) => setForm({ ...form, startDate: e.target.value })}
                required
              />
            </div>
            <div className="grid gap-1.5">
              <label htmlFor="period-end" className="block text-sm font-medium">Fin</label>
              <input
                id="period-end"
                type="date"
                className="w-full h-11 px-3.5 rounded-control border border-line bg-raised text-fg"
                value={form.endDate}
                onChange={(e) => setForm({ ...form, endDate: e.target.value })}
                required
              />
            </div>
          </div>

          <div className="grid gap-1.5">
            <label htmlFor="period-mode" className="block text-sm font-medium">Mode de couverture</label>
            <select
              id="period-mode"
              className="w-full h-11 px-3.5 rounded-control border border-line bg-raised text-fg"
              value={form.mode}
              onChange={(e) => setForm({ ...form, mode: e.target.value as 'OFF' | 'WARN' | 'BLOCK' })}
            >
              <option value="OFF">Désactivé</option>
              <option value="WARN">Avertir</option>
              <option value="BLOCK">Bloquer</option>
            </select>
          </div>

          <div className="flex items-center gap-2">
            <input
              id="period-active"
              type="checkbox"
              className="h-5 w-5 rounded border border-line bg-raised text-primary-ink focus:ring-primary"
              checked={form.active}
              onChange={(e) => setForm({ ...form, active: e.target.checked })}
            />
            <label htmlFor="period-active" className="text-sm font-medium">Active</label>
          </div>

          <div className="grid gap-1.5">
            <span className="block text-sm font-medium">Équipes concernées</span>
            <div className="grid grid-cols-2 gap-2">
              {teams.map((team) => (
                <label key={team.id} className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    className="h-4 w-4 rounded border border-line bg-raised text-primary-ink focus:ring-primary"
                    checked={form.teamIds.includes(team.id)}
                    onChange={() => handleTeamToggle(team.id)}
                  />
                  <span className="text-fg">{team.name}</span>
                </label>
              ))}
            </div>
            <p className="text-xs text-faint">
              Laissez vide pour appliquer à toutes les équipes.
            </p>
          </div>

          <div className="flex items-center gap-3 pt-2">
            <Button type="submit" variant="primary" size="sm" loading={isPending}>
              {editing ? 'Enregistrer' : 'Créer'}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => {
                setEditing(null);
                setForm({
                  title: '',
                  description: '',
                  startDate: '',
                  endDate: '',
                  mode: 'WARN',
                  active: true,
                  teamIds: [],
                });
              }}
            >
              Annuler
            </Button>
          </div>
        </form>
      </Card>
    </>
  );
}
