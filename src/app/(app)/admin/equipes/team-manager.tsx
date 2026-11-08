'use client';

import { Alert, Button, Card } from '@/components/ui';
import { useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { upsertTeamAction } from '@/app/(app)/admin/actions';
import type { AdminResult } from '@/app/(app)/admin/actions';

type SerializedTeam = {
  id: string;
  name: string;
  description: string;
  managerId: string | null;
  managerName: string | null;
  color: string;
  minimumAvailable: number;
  coverageThresholdType: 'ABSOLUTE' | 'PERCENT';
  minimumAvailablePercent: number;
  coverageMode: 'OFF' | 'WARN' | 'BLOCK';
  active: boolean;
  continuityOwner: { id: string; name: string; active: boolean } | null;
  continuityDeputy: { id: string; name: string; active: boolean } | null;
  memberCount: number;
};

type ManagerOption = { id: string; name: string };
type ContinuityEditorOption = { id: string; name: string };

type Props = {
  teams: SerializedTeam[];
  managers: ManagerOption[];
  continuityEditors: ContinuityEditorOption[];
};

export function TeamManager({ teams, managers, continuityEditors }: Props) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [editing, setEditing] = useState<SerializedTeam | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  const [form, setForm] = useState({
    name: '',
    description: '',
    managerId: '',
    continuityOwnerId: '',
    continuityDeputyId: '',
    color: '#3b82f6',
    minimumAvailable: 1,
    coverageThresholdType: 'ABSOLUTE' as 'ABSOLUTE' | 'PERCENT',
    minimumAvailablePercent: 30,
    coverageMode: 'WARN' as 'OFF' | 'WARN' | 'BLOCK',
    active: true,
  });

  const openCreate = () => {
    setEditing(null);
    setForm({
      name: '',
      description: '',
      managerId: '',
      continuityOwnerId: '',
      continuityDeputyId: '',
      color: '#3b82f6',
      minimumAvailable: 1,
      coverageThresholdType: 'ABSOLUTE',
      minimumAvailablePercent: 30,
      coverageMode: 'WARN',
      active: true,
    });
    setError(null);
    setSuccess(null);
  };

  const openEdit = (team: SerializedTeam) => {
    setEditing(team);
    setForm({
      name: team.name,
      description: team.description,
      managerId: team.managerId || '',
      continuityOwnerId: team.continuityOwner?.id || '',
      continuityDeputyId: team.continuityDeputy?.id || '',
      color: team.color,
      minimumAvailable: team.minimumAvailable,
      coverageThresholdType: team.coverageThresholdType,
      minimumAvailablePercent: team.minimumAvailablePercent,
      coverageMode: team.coverageMode,
      active: team.active,
    });
    setError(null);
    setSuccess(null);
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSuccess(null);

    startTransition(async () => {
      const result: AdminResult = await upsertTeamAction(
        editing?.id ?? null,
        {
          name: form.name.trim(),
          description: form.description.trim() || undefined,
          managerId: form.managerId || undefined,
          continuityOwnerId: form.continuityOwnerId || undefined,
          continuityDeputyId: form.continuityDeputyId || undefined,
          color: form.color,
          minimumAvailable: form.minimumAvailable,
          coverageThresholdType: form.coverageThresholdType,
          minimumAvailablePercent: form.minimumAvailablePercent,
          coverageMode: form.coverageMode,
          active: form.active,
        }
      );

      if (result.ok) {
        setSuccess(result.message ?? 'Équipe enregistrée avec succès.');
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
          Nouvelle équipe
        </Button>
        {teams.map((item) => (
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
          {editing ? 'Modifier l’équipe' : 'Nouvelle équipe'}
        </h3>
        <form onSubmit={handleSubmit} className="grid gap-4">
          <div className="grid gap-1.5">
            <label htmlFor="team-name" className="block text-sm font-medium">Nom</label>
            <input
              id="team-name"
              className="w-full h-11 px-3.5 rounded-control border border-line bg-raised text-fg"
              value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
              required
            />
          </div>

          <div className="grid gap-1.5">
            <label htmlFor="team-description" className="block text-sm font-medium">Description</label>
            <textarea
              id="team-description"
              className="w-full h-24 px-3.5 py-2.5 rounded-control border border-line bg-raised text-fg"
              value={form.description}
              onChange={(e) => setForm({ ...form, description: e.target.value })}
              placeholder="Optionnel"
            />
          </div>

          <div className="grid gap-1.5">
            <label htmlFor="team-manager" className="block text-sm font-medium">Responsable d’équipe</label>
            <select
              id="team-manager"
              className="w-full h-11 px-3.5 rounded-control border border-line bg-raised text-fg"
              value={form.managerId}
              onChange={(e) => setForm({ ...form, managerId: e.target.value })}
            >
              <option value="">Aucun</option>
              {managers.map((m) => (
                <option key={m.id} value={m.id}>{m.name}</option>
              ))}
            </select>
            <p className="text-xs text-muted">
              Ce rattachement opérationnel est indépendant de l’accès Administration.{' '}
              <Link href="/admin/utilisateurs" className="font-medium text-primary-ink hover:underline">
                Attribuer le grade Manager
              </Link>
              {' '}sur le compte si nécessaire.
            </p>
          </div>

          <fieldset className="grid gap-4 rounded-card border border-line bg-sunken p-4">
            <legend className="px-1 text-sm font-semibold text-fg">
              Responsables de continuité
            </legend>
            <p className="text-xs text-muted">
              Le référent et son suppléant peuvent régler les seuils de cette activité.
              Leur accès effectif dépend aussi de leur grade et de leur niveau d’accès.
            </p>
            <div className="grid gap-4 md:grid-cols-2">
              <div className="grid gap-1.5">
                <label htmlFor="team-continuity-owner" className="block text-sm font-medium">
                  Référent
                </label>
                <select
                  id="team-continuity-owner"
                  className="h-11 w-full rounded-control border border-line bg-raised px-3.5 text-fg"
                  value={form.continuityOwnerId}
                  onChange={(e) => setForm({ ...form, continuityOwnerId: e.target.value })}
                >
                  <option value="">Aucun</option>
                  {continuityEditors.map((person) => (
                    <option
                      key={person.id}
                      value={person.id}
                      disabled={person.id === form.continuityDeputyId}
                    >
                      {person.name}
                    </option>
                  ))}
                </select>
                {editing?.continuityOwner && !editing.continuityOwner.active && (
                  <p className="text-xs text-warning">
                    Le référent enregistré n’est plus actif : choisissez un remplaçant.
                  </p>
                )}
              </div>

              <div className="grid gap-1.5">
                <label htmlFor="team-continuity-deputy" className="block text-sm font-medium">
                  Suppléant
                </label>
                <select
                  id="team-continuity-deputy"
                  className="h-11 w-full rounded-control border border-line bg-raised px-3.5 text-fg"
                  value={form.continuityDeputyId}
                  onChange={(e) => setForm({ ...form, continuityDeputyId: e.target.value })}
                >
                  <option value="">Aucun</option>
                  {continuityEditors.map((person) => (
                    <option
                      key={person.id}
                      value={person.id}
                      disabled={person.id === form.continuityOwnerId}
                    >
                      {person.name}
                    </option>
                  ))}
                </select>
                {editing?.continuityDeputy && !editing.continuityDeputy.active && (
                  <p className="text-xs text-warning">
                    Le suppléant enregistré n’est plus actif : choisissez un remplaçant.
                  </p>
                )}
              </div>
            </div>
          </fieldset>

          <div className="grid gap-1.5">
            <label htmlFor="team-color" className="block text-sm font-medium">Couleur</label>
            <div className="flex items-center gap-3">
              <input
                id="team-color"
                type="color"
                className="h-10 w-10 rounded-control border border-line bg-raised p-1"
                value={form.color}
                onChange={(e) => setForm({ ...form, color: e.target.value })}
              />
              <span className="tabular text-fg">{form.color.toUpperCase()}</span>
            </div>
          </div>

          <div className="grid gap-1.5">
            <label htmlFor="team-threshold-type" className="block text-sm font-medium">Type de seuil</label>
            <select
              id="team-threshold-type"
              className="w-full h-11 px-3.5 rounded-control border border-line bg-raised text-fg"
              value={form.coverageThresholdType}
              onChange={(e) => setForm({
                ...form,
                coverageThresholdType: e.target.value as 'ABSOLUTE' | 'PERCENT',
              })}
            >
              <option value="ABSOLUTE">Nombre de personnes</option>
              <option value="PERCENT">Pourcentage de l’effectif planifié</option>
            </select>
          </div>

          <div className="grid gap-1.5">
            <label htmlFor="team-minimum" className="block text-sm font-medium">
              {form.coverageThresholdType === 'PERCENT'
                ? 'Pourcentage minimum disponible'
                : 'Minimum de personnes disponibles'}
            </label>
            <input
              id="team-minimum"
              type="number"
              min={0}
              max={form.coverageThresholdType === 'PERCENT' ? 100 : 500}
              className="w-full h-11 px-3.5 rounded-control border border-line bg-raised text-fg"
              value={form.coverageThresholdType === 'PERCENT'
                ? form.minimumAvailablePercent
                : form.minimumAvailable}
              onChange={(e) => setForm(form.coverageThresholdType === 'PERCENT'
                ? { ...form, minimumAvailablePercent: Number(e.target.value) }
                : { ...form, minimumAvailable: Number(e.target.value) })}
            />
            {form.coverageThresholdType === 'PERCENT' && (
              <p className="text-xs text-muted">
                Arrondi à la personne supérieure pour chaque matin et après-midi.
              </p>
            )}
          </div>

          <div className="grid gap-1.5">
            <label htmlFor="team-coverage" className="block text-sm font-medium">Mode de couverture</label>
            <select
              id="team-coverage"
              className="w-full h-11 px-3.5 rounded-control border border-line bg-raised text-fg"
              value={form.coverageMode}
              onChange={(e) => setForm({ ...form, coverageMode: e.target.value as 'OFF' | 'WARN' | 'BLOCK' })}
            >
              <option value="OFF">Désactivé</option>
              <option value="WARN">Avertir</option>
              <option value="BLOCK">Bloquer</option>
            </select>
          </div>

          <div className="flex items-center gap-2">
            <input
              id="team-active"
              type="checkbox"
              className="h-5 w-5 rounded border border-line bg-raised text-primary-ink focus:ring-primary"
              checked={form.active}
              onChange={(e) => setForm({ ...form, active: e.target.checked })}
            />
            <label htmlFor="team-active" className="text-sm font-medium">Active</label>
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
                  name: '',
                  description: '',
                  managerId: '',
                  continuityOwnerId: '',
                  continuityDeputyId: '',
                  color: '#3b82f6',
                  minimumAvailable: 1,
                  coverageThresholdType: 'ABSOLUTE',
                  minimumAvailablePercent: 30,
                  coverageMode: 'WARN',
                  active: true,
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
