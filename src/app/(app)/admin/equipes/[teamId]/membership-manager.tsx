'use client';

import { useMemo, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { CalendarRange, Search, UserRoundCheck, X } from 'lucide-react';
import { Alert, Avatar, Button, Card, Pill, cn } from '@/components/ui';
import {
  setTeamAssignmentAction,
  type TeamAssignmentResult,
} from './actions';

type MembershipKind = 'NONE' | 'PRIMARY' | 'SECONDARY';

export interface TeamMemberCandidate {
  id: string;
  name: string;
  email: string;
  status: 'ACTIVE' | 'DISABLED';
  kind: MembershipKind;
  primaryTeamName: string | null;
  startDate: string | null;
  endDate: string | null;
  avatarEmoji: string | null;
  avatarColor: string | null;
  hasImage: boolean;
  avatarZoom: number;
  avatarOffsetX: number;
  avatarOffsetY: number;
}

const inputClass =
  'h-11 w-full rounded-control border border-line bg-raised px-3.5 text-fg';

function kindLabel(kind: MembershipKind): string {
  if (kind === 'PRIMARY') return 'Principale';
  if (kind === 'SECONDARY') return 'Secondaire';
  return 'Hors équipe';
}

export function MembershipManager({
  teamId,
  teamName,
  members,
}: {
  teamId: string;
  teamName: string;
  members: TeamMemberCandidate[];
}) {
  const router = useRouter();
  const [query, setQuery] = useState('');
  const [scope, setScope] = useState<'MEMBERS' | 'ALL'>('MEMBERS');
  const [editing, setEditing] = useState<TeamMemberCandidate | null>(null);
  const [kind, setKind] = useState<MembershipKind>('NONE');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [result, setResult] = useState<TeamAssignmentResult | null>(null);
  const [pending, startTransition] = useTransition();

  const filtered = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase('fr');
    return members.filter((member) => {
      if (scope === 'MEMBERS' && member.kind === 'NONE') return false;
      return !needle
        || member.name.toLocaleLowerCase('fr').includes(needle)
        || member.email.toLocaleLowerCase('fr').includes(needle);
    });
  }, [members, query, scope]);

  function open(member: TeamMemberCandidate) {
    setEditing(member);
    setKind(member.kind);
    setStartDate(member.startDate ?? '');
    setEndDate(member.endDate ?? '');
    setResult(null);
  }

  function save() {
    if (!editing) return;
    startTransition(async () => {
      const response = await setTeamAssignmentAction({
        userId: editing.id,
        teamId,
        kind,
        startDate: kind === 'SECONDARY' ? startDate : '',
        endDate: kind === 'SECONDARY' ? endDate : '',
      });
      setResult(response);
      if (response.ok) {
        setEditing(null);
        router.refresh();
      }
    });
  }

  return (
    <div className="space-y-4">
      {result && (
        <Alert level={result.ok ? 'success' : 'danger'}>
          {result.ok ? result.message : result.error}
        </Alert>
      )}

      <Card className="space-y-3">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
          <label className="relative min-w-0 flex-1">
            <Search
              className="pointer-events-none absolute left-3 top-3 h-4 w-4 text-faint"
              aria-hidden
            />
            <span className="sr-only">Rechercher une personne</span>
            <input
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Rechercher une personne…"
              className={cn(inputClass, 'pl-9')}
            />
          </label>
          <div
            className="inline-flex h-11 rounded-control border border-line bg-sunken p-1"
            role="group"
            aria-label="Personnes affichées"
          >
            {([
              ['MEMBERS', 'Membres'],
              ['ALL', 'Toute l’organisation'],
            ] as const).map(([value, label]) => (
              <button
                key={value}
                type="button"
                onClick={() => setScope(value)}
                aria-pressed={scope === value}
                className={cn(
                  'press rounded-[calc(var(--radius-control)-0.25rem)] px-3 text-sm font-medium',
                  scope === value
                    ? 'bg-raised text-fg shadow-sm'
                    : 'text-muted hover:text-fg',
                )}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
        <p className="text-xs leading-relaxed text-muted">
          Une personne peut participer à plusieurs équipes. Son équipe principale
          reste distincte ; les rattachements secondaires peuvent être bornés dans le temps.
        </p>
      </Card>

      {editing && (
        <Card className="space-y-4 fade-up" aria-labelledby="membership-editor-title">
          <div className="flex items-start justify-between gap-3">
            <div>
              <h2 id="membership-editor-title" className="font-semibold text-fg">
                {editing.name} · {teamName}
              </h2>
              <p className="mt-1 text-sm text-muted">
                Choisissez la place de cette équipe pour cette personne.
              </p>
            </div>
            <button
              type="button"
              onClick={() => setEditing(null)}
              className="press inline-flex h-9 w-9 items-center justify-center rounded-control text-muted hover:bg-sunken"
              aria-label="Fermer l’éditeur"
            >
              <X className="h-4 w-4" aria-hidden />
            </button>
          </div>

          <fieldset className="grid gap-2 sm:grid-cols-3">
            <legend className="sr-only">Type de rattachement</legend>
            {([
              ['NONE', 'Hors équipe', 'Aucun lien avec cette équipe.'],
              ['PRIMARY', 'Équipe principale', 'Repère organisationnel permanent.'],
              ['SECONDARY', 'Équipe secondaire', 'Participation complémentaire, avec dates optionnelles.'],
            ] as const).map(([value, label, description]) => (
              <label
                key={value}
                className={cn(
                  'cursor-pointer rounded-control border p-3 transition-colors',
                  kind === value
                    ? 'border-primary bg-primary-soft'
                    : 'border-line bg-raised hover:bg-sunken',
                )}
              >
                <input
                  type="radio"
                  name="membership-kind"
                  value={value}
                  checked={kind === value}
                  onChange={() => setKind(value)}
                  className="sr-only"
                />
                <span className="block text-sm font-semibold text-fg">{label}</span>
                <span className="mt-1 block text-xs leading-relaxed text-muted">
                  {description}
                </span>
              </label>
            ))}
          </fieldset>

          {kind === 'SECONDARY' && (
            <div className="grid gap-3 rounded-control border border-line bg-sunken p-4 sm:grid-cols-2">
              <label className="space-y-1.5">
                <span className="text-sm font-medium">À partir du</span>
                <input
                  type="date"
                  value={startDate}
                  max={endDate || undefined}
                  onChange={(event) => setStartDate(event.target.value)}
                  className={inputClass}
                />
              </label>
              <label className="space-y-1.5">
                <span className="text-sm font-medium">Jusqu’au</span>
                <input
                  type="date"
                  value={endDate}
                  min={startDate || undefined}
                  onChange={(event) => setEndDate(event.target.value)}
                  className={inputClass}
                />
              </label>
              <p className="text-xs text-muted sm:col-span-2">
                Laissez une date vide pour un rattachement sans limite de ce côté.
              </p>
            </div>
          )}

          {kind === 'PRIMARY' && editing.primaryTeamName && editing.kind !== 'PRIMARY' && (
            <Alert level="info">
              « {editing.primaryTeamName} » ne sera plus son équipe principale.
              Aucun rattachement secondaire n’y sera créé automatiquement.
            </Alert>
          )}

          <div className="flex flex-wrap gap-2">
            <Button type="button" onClick={save} loading={pending}>
              Enregistrer le rattachement
            </Button>
            <Button type="button" variant="ghost" onClick={() => setEditing(null)}>
              Annuler
            </Button>
          </div>
        </Card>
      )}

      <Card padded={false} className="divide-y divide-line overflow-hidden">
        {filtered.map((member) => (
          <button
            key={member.id}
            type="button"
            onClick={() => open(member)}
            className={cn(
              'press flex w-full items-center gap-3 px-4 py-3 text-left hover:bg-sunken sm:px-5',
              member.status === 'DISABLED' && 'opacity-55',
            )}
          >
            <Avatar
              name={member.name}
              size="sm"
              emoji={member.avatarEmoji}
              color={member.avatarColor ?? undefined}
              imageUrl={member.hasImage ? `/avatars/${member.id}` : null}
              zoom={member.avatarZoom}
              offsetX={member.avatarOffsetX}
              offsetY={member.avatarOffsetY}
            />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm font-semibold text-fg">
                {member.name}
              </span>
              <span className="block truncate text-xs text-muted">{member.email}</span>
            </span>
            <span className="hidden min-w-0 text-right sm:block">
              {member.kind === 'SECONDARY' && (
                <span className="flex items-center justify-end gap-1 text-xs text-muted">
                  <CalendarRange className="h-3.5 w-3.5" aria-hidden />
                  {member.startDate ?? 'sans début'} → {member.endDate ?? 'sans fin'}
                </span>
              )}
              {member.kind === 'PRIMARY' && (
                <span className="flex items-center justify-end gap-1 text-xs text-muted">
                  <UserRoundCheck className="h-3.5 w-3.5" aria-hidden />
                  repère principal
                </span>
              )}
            </span>
            <Pill tone={member.kind === 'PRIMARY' ? 'info' : 'neutral'}>
              {kindLabel(member.kind)}
            </Pill>
          </button>
        ))}
        {filtered.length === 0 && (
          <p className="px-5 py-9 text-center text-sm text-muted">
            {scope === 'MEMBERS'
              ? 'Aucun membre dans cette équipe pour le moment.'
              : 'Aucune personne ne correspond à la recherche.'}
          </p>
        )}
      </Card>
    </div>
  );
}
