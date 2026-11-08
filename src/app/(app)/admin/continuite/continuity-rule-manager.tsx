'use client';

import { useState, useTransition } from 'react';
import Link from 'next/link';
import { Palette } from 'lucide-react';
import { Alert, Button, Card, Pill } from '@/components/ui';
import { TeamAvatar } from '@/components/team-avatar';
import {
  updateAssignedContinuityRuleAction,
  type ContinuityRuleResult,
} from './actions';

export interface AssignedContinuityTeam {
  id: string;
  name: string;
  color: string;
  avatarKind: 'EMOJI' | 'IMAGE';
  avatarValue: string | null;
  avatarZoom: number;
  avatarOffsetX: number;
  avatarOffsetY: number;
  responsibility: 'Responsable' | 'Référent' | 'Suppléant';
  coverageThresholdType: 'ABSOLUTE' | 'PERCENT';
  minimumAvailable: number;
  minimumAvailablePercent: number;
  coverageMode: 'OFF' | 'WARN' | 'BLOCK';
}

function ContinuityRuleCard({ team }: { team: AssignedContinuityTeam }) {
  const [isPending, startTransition] = useTransition();
  const [result, setResult] = useState<ContinuityRuleResult | null>(null);
  const [form, setForm] = useState({
    coverageThresholdType: team.coverageThresholdType,
    minimumAvailable: team.minimumAvailable,
    minimumAvailablePercent: team.minimumAvailablePercent,
    coverageMode: team.coverageMode,
  });

  const save = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setResult(null);
    startTransition(async () => {
      setResult(await updateAssignedContinuityRuleAction({
        teamId: team.id,
        ...form,
      }));
    });
  };

  return (
    <Card className="grid gap-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3">
          <TeamAvatar
            teamId={team.id}
            name={team.name}
            color={team.color}
            kind={team.avatarKind}
            value={team.avatarValue}
            zoom={team.avatarZoom}
            offsetX={team.avatarOffsetX}
            offsetY={team.avatarOffsetY}
            size="md"
          />
          <div>
            <h2 className="font-semibold text-fg">{team.name}</h2>
            <p className="text-xs text-muted">Calcul indépendant pour chaque matin et après-midi.</p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Link
            href={`/admin/equipes/${team.id}/avatar`}
            className="press inline-flex h-8 items-center gap-1.5 rounded-control border border-line bg-raised px-2.5 text-xs font-medium text-fg hover:border-primary/40"
          >
            <Palette className="h-3.5 w-3.5 text-primary-ink" aria-hidden />
            Avatar
          </Link>
          <Pill tone={team.responsibility === 'Suppléant' ? 'info' : 'neutral'}>
            {team.responsibility}
          </Pill>
        </div>
      </div>

      {result && (
        <Alert level={result.ok ? 'success' : 'danger'}>
          {result.ok ? result.message : result.error}
        </Alert>
      )}

      <form onSubmit={save} className="grid gap-4 md:grid-cols-[1.25fr_1fr_1fr_auto] md:items-end">
        <div className="grid gap-1.5">
          <label htmlFor={`threshold-${team.id}`} className="text-sm font-medium">
            Seuil
          </label>
          <select
            id={`threshold-${team.id}`}
            className="h-11 w-full rounded-control border border-line bg-raised px-3.5 text-fg"
            value={form.coverageThresholdType}
            onChange={(event) => setForm({
              ...form,
              coverageThresholdType: event.target.value as 'ABSOLUTE' | 'PERCENT',
            })}
          >
            <option value="ABSOLUTE">Nombre de personnes</option>
            <option value="PERCENT">Pourcentage de l’effectif</option>
          </select>
        </div>

        <div className="grid gap-1.5">
          <label htmlFor={`minimum-${team.id}`} className="text-sm font-medium">
            {form.coverageThresholdType === 'PERCENT' ? 'Minimum (%)' : 'Minimum présent'}
          </label>
          <input
            id={`minimum-${team.id}`}
            type="number"
            min={0}
            max={form.coverageThresholdType === 'PERCENT' ? 100 : 500}
            className="h-11 w-full rounded-control border border-line bg-raised px-3.5 text-fg"
            value={form.coverageThresholdType === 'PERCENT'
              ? form.minimumAvailablePercent
              : form.minimumAvailable}
            onChange={(event) => setForm(form.coverageThresholdType === 'PERCENT'
              ? { ...form, minimumAvailablePercent: Number(event.target.value) }
              : { ...form, minimumAvailable: Number(event.target.value) })}
          />
        </div>

        <div className="grid gap-1.5">
          <label htmlFor={`mode-${team.id}`} className="text-sm font-medium">
            Réaction
          </label>
          <select
            id={`mode-${team.id}`}
            className="h-11 w-full rounded-control border border-line bg-raised px-3.5 text-fg"
            value={form.coverageMode}
            onChange={(event) => setForm({
              ...form,
              coverageMode: event.target.value as 'OFF' | 'WARN' | 'BLOCK',
            })}
          >
            <option value="OFF">Désactivée</option>
            <option value="WARN">Avertir</option>
            <option value="BLOCK">Bloquer la demande</option>
          </select>
        </div>

        <Button type="submit" size="md" loading={isPending}>
          Enregistrer
        </Button>
      </form>

      {form.coverageThresholdType === 'PERCENT' && (
        <p className="text-xs text-muted">
          Le minimum est arrondi à la personne supérieure selon l’effectif réellement
          planifié sur la demi-journée.
        </p>
      )}
    </Card>
  );
}

export function ContinuityRuleManager({ teams }: { teams: AssignedContinuityTeam[] }) {
  return (
    <div className="grid gap-4">
      {teams.map((team) => <ContinuityRuleCard key={team.id} team={team} />)}
    </div>
  );
}
