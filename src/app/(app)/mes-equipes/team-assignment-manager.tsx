'use client';

// Gestion de ses responsabilités d'équipe : prise d'équipes orphelines,
// cession négociée entre managers, co-gestion et rattachements en lecture.

import { useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { Handshake, LogOut, Plus, Send, X } from 'lucide-react';
import { Alert, Button, Card, Pill, cn } from '@/components/ui';
import type { TeamCard, TransferCard } from '@/server/services/team-assignment';
import {
  cancelTeamTransferAction,
  claimTeamAction,
  decideTeamTransferAction,
  proposeTeamTransferAction,
  releaseTeamAction,
  type AssignmentResult,
} from './actions';

interface Candidate { id: string; name: string }

const inputClass = 'w-full h-11 px-3.5 rounded-control border border-line bg-raised text-fg';

function TeamRow({
  team,
  tone,
  children,
}: {
  team: TeamCard;
  tone: 'mine' | 'co' | 'member' | 'orphan';
  children?: React.ReactNode;
}) {
  const label = {
    mine: { text: 'Responsable', tone: 'success' as const },
    co: { text: 'Co-gestion', tone: 'info' as const },
    member: { text: 'Rattaché', tone: 'neutral' as const },
    orphan: { text: 'Sans responsable', tone: 'warning' as const },
  }[tone];
  return (
    <li className="flex flex-wrap items-center gap-3 px-4 py-3">
      <span
        className="h-8 w-8 rounded-control shrink-0 border border-line"
        style={{ backgroundColor: team.color }}
        aria-hidden
      />
      <span className="flex-1 min-w-40">
        <span className="block text-sm font-medium leading-snug">{team.name}</span>
        <span className="block text-xs text-muted">
          {team.memberCount} rattachement{team.memberCount > 1 ? 's' : ''}
          {team.managerName ? ` · responsable : ${team.managerName}` : ''}
        </span>
      </span>
      <Pill tone={label.tone}>{label.text}</Pill>
      {children}
    </li>
  );
}

export function TeamAssignmentManager({
  mine,
  coManaged,
  memberOf,
  unclaimed,
  incoming,
  outgoing,
  candidates,
}: {
  mine: TeamCard[];
  coManaged: TeamCard[];
  memberOf: TeamCard[];
  unclaimed: TeamCard[];
  incoming: TransferCard[];
  outgoing: TransferCard[];
  candidates: Candidate[];
}) {
  const router = useRouter();
  const [result, setResult] = useState<AssignmentResult | null>(null);
  const [pending, start] = useTransition();
  const [transferFor, setTransferFor] = useState<string | null>(null);
  const [transferTarget, setTransferTarget] = useState('');
  const [transferMessage, setTransferMessage] = useState('');

  const run = (fn: () => Promise<AssignmentResult>, closeEditor = false) =>
    start(async () => {
      const res = await fn();
      setResult(res);
      if (res.ok) {
        if (closeEditor) {
          setTransferFor(null);
          setTransferTarget('');
          setTransferMessage('');
        }
        router.refresh();
      }
    });

  return (
    <div className="space-y-5">
      {result && !result.ok && <Alert level="danger">{result.error}</Alert>}

      {incoming.length > 0 && (
        <section aria-label="Cessions proposées" className="space-y-2">
          <h2 className="text-sm font-semibold">Cessions proposées à valider</h2>
          <Card padded={false} className="divide-y divide-line">
            {incoming.map((request) => (
              <li key={request.id} className="flex flex-wrap items-center gap-3 px-4 py-3.5">
                <span
                  className="h-8 w-8 rounded-control shrink-0 border border-line"
                  style={{ backgroundColor: request.teamColor }}
                  aria-hidden
                />
                <span className="flex-1 min-w-48">
                  <span className="block text-sm font-medium leading-snug">
                    {request.teamName} — proposé par {request.counterpartName}
                  </span>
                  {request.message && (
                    <span className="block text-xs text-muted leading-relaxed">« {request.message} »</span>
                  )}
                </span>
                <div className="flex gap-2">
                  <Button
                    size="sm"
                    disabled={pending}
                    onClick={() => run(() => decideTeamTransferAction(request.id, true))}
                  >
                    <Handshake className="h-4 w-4" aria-hidden /> Prendre la responsabilité
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    className="text-danger"
                    disabled={pending}
                    onClick={() => run(() => decideTeamTransferAction(request.id, false))}
                  >
                    <X className="h-4 w-4" aria-hidden /> Refuser
                  </Button>
                </div>
              </li>
            ))}
          </Card>
        </section>
      )}

      {mine.length > 0 && (
        <section aria-label="Mes équipes" className="space-y-2">
          <h2 className="text-sm font-semibold">Équipes dont je suis responsable</h2>
          <Card padded={false}>
            <ul className="divide-y divide-line">
              {mine.map((team) => (
                <TeamRow key={team.id} team={team} tone="mine">
                  {transferFor === team.id ? (
                    <div className={cn('basis-full space-y-2 rounded-control bg-sunken/45 p-3')}>
                      <div className="flex flex-wrap gap-2">
                        <select
                          aria-label="Manager destinataire de la cession"
                          value={transferTarget}
                          onChange={(event) => setTransferTarget(event.target.value)}
                          className={cn(inputClass, 'h-10 flex-1 min-w-56')}
                        >
                          <option value="">Choisir un manager…</option>
                          {candidates.map((candidate) => (
                            <option key={candidate.id} value={candidate.id}>{candidate.name}</option>
                          ))}
                        </select>
                        <Button
                          size="sm"
                          disabled={pending || !transferTarget}
                          onClick={() => run(() => proposeTeamTransferAction({
                            teamId: team.id,
                            toManagerId: transferTarget,
                            message: transferMessage,
                          }), true)}
                        >
                          <Send className="h-4 w-4" aria-hidden /> Proposer
                        </Button>
                        <Button size="sm" variant="ghost" onClick={() => setTransferFor(null)}>
                          Annuler
                        </Button>
                      </div>
                      <input
                        type="text"
                        value={transferMessage}
                        onChange={(event) => setTransferMessage(event.target.value)}
                        maxLength={500}
                        placeholder="Message facultatif (contexte, échéance…)"
                        aria-label="Message de la proposition"
                        className={cn(inputClass, 'h-10')}
                      />
                    </div>
                  ) : (
                    <div className="flex gap-2">
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={pending}
                        onClick={() => { setTransferFor(team.id); setTransferTarget(''); }}
                      >
                        <Send className="h-4 w-4" aria-hidden /> Proposer une cession
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        className="text-danger"
                        disabled={pending}
                        onClick={() => run(() => releaseTeamAction(team.id))}
                      >
                        <LogOut className="h-4 w-4" aria-hidden /> Rendre
                      </Button>
                    </div>
                  )}
                </TeamRow>
              ))}
            </ul>
          </Card>
        </section>
      )}

      {outgoing.length > 0 && (
        <section aria-label="Cessions en attente" className="space-y-2">
          <h2 className="text-sm font-semibold">Mes propositions en attente</h2>
          <Card padded={false} className="divide-y divide-line">
            {outgoing.map((request) => (
              <li key={request.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
                <span
                  className="h-3 w-3 rounded-full shrink-0"
                  style={{ backgroundColor: request.teamColor }}
                  aria-hidden
                />
                <span className="flex-1 min-w-40 text-sm">
                  {request.teamName} → {request.counterpartName}
                </span>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={pending}
                  onClick={() => run(() => cancelTeamTransferAction(request.id))}
                >
                  Retirer
                </Button>
              </li>
            ))}
          </Card>
        </section>
      )}

      {unclaimed.length > 0 && (
        <section aria-label="Équipes sans responsable" className="space-y-2">
          <h2 className="text-sm font-semibold">Équipes sans responsable</h2>
          <Card padded={false}>
            <ul className="divide-y divide-line">
              {unclaimed.map((team) => (
                <TeamRow key={team.id} team={team} tone="orphan">
                  <Button
                    size="sm"
                    disabled={pending}
                    onClick={() => run(() => claimTeamAction(team.id))}
                  >
                    <Plus className="h-4 w-4" aria-hidden /> M’en occuper
                  </Button>
                </TeamRow>
              ))}
            </ul>
          </Card>
          <p className="text-xs text-muted px-1">
            Une équipe déjà dirigée par un autre manager ne peut pas être prise directement :
            demandez-lui une cession, il la proposera depuis sa propre liste.
          </p>
        </section>
      )}

      {coManaged.length > 0 && (
        <section aria-label="Co-gestion" className="space-y-2">
          <h2 className="text-sm font-semibold">Équipes co-gérées (éditeur)</h2>
          <Card padded={false}>
            <ul className="divide-y divide-line">
              {coManaged.map((team) => <TeamRow key={team.id} team={team} tone="co" />)}
            </ul>
          </Card>
        </section>
      )}

      {memberOf.length > 0 && (
        <section aria-label="Rattachements" className="space-y-2">
          <h2 className="text-sm font-semibold">Équipes où je suis rattaché</h2>
          <Card padded={false}>
            <ul className="divide-y divide-line">
              {memberOf.map((team) => <TeamRow key={team.id} team={team} tone="member" />)}
            </ul>
          </Card>
        </section>
      )}

      {mine.length + unclaimed.length + incoming.length + coManaged.length + memberOf.length === 0 && (
        <Card className="p-8 text-center">
          <p className="text-sm text-muted">
            Aucune équipe pour l’instant. Les équipes sans responsable apparaîtront ici.
          </p>
        </Card>
      )}
    </div>
  );
}
