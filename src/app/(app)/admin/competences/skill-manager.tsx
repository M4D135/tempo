'use client';

import { Alert, Button, Card } from '@/components/ui';
import { useState, useSyncExternalStore, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { upsertSkillAction } from '@/app/(app)/admin/actions';
import type { AdminResult } from '@/app/(app)/admin/actions';
import { useUnsavedChanges } from '@/lib/use-unsaved-changes';

type SerializedSkill = {
  id: string;
  name: string;
  description: string;
  criticality: number;
  minimumAvailable: number;
  mode: 'OFF' | 'WARN' | 'BLOCK';
  active: boolean;
  holderIds: string[];
  holders: { id: string; name: string }[];
};

type UserOption = { id: string; name: string };

type Props = {
  skills: SerializedSkill[];
  users: UserOption[];
};
const subscribeToHydration = () => () => undefined;

export function SkillManager({ skills, users }: Props) {
  const ready = useSyncExternalStore(subscribeToHydration, () => true, () => false);
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [editing, setEditing] = useState<SerializedSkill | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  const [form, setForm] = useState({
    name: '',
    description: '',
    criticality: 1,
    minimumAvailable: 1,
    mode: 'WARN' as 'OFF' | 'WARN' | 'BLOCK',
    active: true,
    holderIds: [] as string[],
  });
  const [baseline, setBaseline] = useState(JSON.stringify(form));
  const { confirmDiscardChanges } = useUnsavedChanges(JSON.stringify(form) !== baseline);

  const openCreate = () => {
    if (!confirmDiscardChanges()) return;
    setEditing(null);
    setForm({
      name: '',
      description: '',
      criticality: 1,
      minimumAvailable: 1,
      mode: 'WARN',
      active: true,
      holderIds: [],
    });
    setError(null);
    setSuccess(null);
    setBaseline(JSON.stringify({ name: '', description: '', criticality: 1, minimumAvailable: 1, mode: 'WARN', active: true, holderIds: [] }));
  };

  const openEdit = (skill: SerializedSkill) => {
    if (!confirmDiscardChanges()) return;
    setEditing(skill);
    setForm({
      name: skill.name,
      description: skill.description,
      criticality: skill.criticality,
      minimumAvailable: skill.minimumAvailable,
      mode: skill.mode,
      active: skill.active,
      holderIds: skill.holderIds,
    });
    setError(null);
    setSuccess(null);
    setBaseline(JSON.stringify({ name: skill.name, description: skill.description, criticality: skill.criticality, minimumAvailable: skill.minimumAvailable, mode: skill.mode, active: skill.active, holderIds: skill.holderIds }));
  };

  const handleHolderToggle = (userId: string) => {
    setForm((prev) => ({
      ...prev,
      holderIds: prev.holderIds.includes(userId)
        ? prev.holderIds.filter((id) => id !== userId)
        : [...prev.holderIds, userId],
    }));
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSuccess(null);

    startTransition(async () => {
      try {
        const result: AdminResult = await upsertSkillAction(
        editing?.id ?? null,
        {
          name: form.name.trim(),
          description: form.description.trim() || undefined,
          criticality: form.criticality,
          minimumAvailable: form.minimumAvailable,
          mode: form.mode,
          active: form.active,
          holderIds: form.holderIds,
        }
      );

      if (result.ok) {
        setBaseline(JSON.stringify(form));
        setSuccess(result.message ?? 'Compétence enregistrée avec succès.');
        router.refresh();
      } else {
        setError(result.error);
      }
      } catch { setError('La réponse du serveur n’a pas pu être confirmée. Vérifiez la liste avant de réessayer ; votre saisie est conservée.'); }
    });
  };

  return (
    <fieldset disabled={!ready || isPending} className="min-w-0">
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <Button variant="primary" size="sm" onClick={openCreate}>
          Nouvelle compétence
        </Button>
        {skills.map((item) => (
          <button
            key={item.id}
            type="button"
            onClick={() => openEdit(item)}
            aria-pressed={editing?.id === item.id}
            className={`h-8 px-3 rounded-full text-sm font-medium inline-flex items-center ${editing?.id === item.id ? 'bg-primary-soft text-primary-ink' : 'text-muted hover:bg-sunken'}`}
          >
            {item.name}
          </button>
        ))}
      </div>

      {error && <Alert level="danger">{error}</Alert>}
      {success && <Alert level="success">{success}</Alert>}

      <Card padded className="mt-4">
        <h3 className="mb-4 text-sm font-medium text-fg">
          {editing ? 'Modifier la compétence' : 'Nouvelle compétence'}
        </h3>
        <form method="post" onSubmit={handleSubmit} className="grid gap-4">
          <div className="grid gap-1.5">
            <label htmlFor="skill-name" className="block text-sm font-medium">Nom</label>
            <input
              id="skill-name"
              className="w-full h-11 px-3.5 rounded-control border border-line bg-raised text-fg"
              value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
              required
            />
          </div>

          <div className="grid gap-1.5">
            <label htmlFor="skill-description" className="block text-sm font-medium">Description</label>
            <textarea
              id="skill-description"
              className="w-full h-24 px-3.5 py-2.5 rounded-control border border-line bg-raised text-fg"
              value={form.description}
              onChange={(e) => setForm({ ...form, description: e.target.value })}
              placeholder="Optionnel"
            />
          </div>

          <div className="grid gap-1.5">
            <label htmlFor="skill-criticality" className="block text-sm font-medium">Criticité</label>
            <select
              id="skill-criticality"
              className="w-full h-11 px-3.5 rounded-control border border-line bg-raised text-fg"
              value={form.criticality}
              onChange={(e) => setForm({ ...form, criticality: Number(e.target.value) })}
            >
              <option value={1}>1 – Info</option>
              <option value={2}>2 – Important</option>
              <option value={3}>3 – Critique</option>
            </select>
          </div>

          <div className="grid gap-1.5">
            <label htmlFor="skill-minimum" className="block text-sm font-medium">Minimum disponible</label>
            <input
              id="skill-minimum"
              type="number"
              min={0}
              max={100}
              className="w-full h-11 px-3.5 rounded-control border border-line bg-raised text-fg"
              value={form.minimumAvailable}
              onChange={(e) => setForm({ ...form, minimumAvailable: Number(e.target.value) })}
            />
          </div>

          <div className="grid gap-1.5">
            <label htmlFor="skill-mode" className="block text-sm font-medium">Mode de couverture</label>
            <select
              id="skill-mode"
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
              id="skill-active"
              type="checkbox"
              className="h-5 w-5 rounded border border-line bg-raised text-primary-ink focus:ring-primary"
              checked={form.active}
              onChange={(e) => setForm({ ...form, active: e.target.checked })}
            />
            <label htmlFor="skill-active" className="text-sm font-medium">Active</label>
          </div>

          <div className="grid gap-1.5">
            <span className="block text-sm font-medium">Détenteurs actuels ou à venir</span>
            <p className="text-xs text-muted">Une nouvelle attribution commence aujourd’hui. Retirer une personne clôture sa validité à hier et conserve son historique. Pour une autre échéance, utilisez les dates de qualification plus bas.</p>
            <div className="grid grid-cols-2 gap-2">
              {users.map((user) => (
                <label key={user.id} className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    className="h-4 w-4 rounded border border-line bg-raised text-primary-ink focus:ring-primary"
                    checked={form.holderIds.includes(user.id)}
                    onChange={() => handleHolderToggle(user.id)}
                  />
                  <span className="text-fg">{user.name}</span>
                </label>
              ))}
            </div>
          </div>

          <div className="flex items-center gap-3 pt-2">
            <Button type="submit" variant="primary" size="sm" loading={isPending}>
              {editing ? 'Enregistrer' : 'Créer'}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={openCreate}
            >
              Annuler
            </Button>
          </div>
        </form>
      </Card>
    </fieldset>
  );
}
