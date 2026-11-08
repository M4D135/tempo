'use client';

import { useState, useTransition } from 'react';
import { KeyRound, RadioTower } from 'lucide-react';
import { Button } from '@/components/ui';
import { provisionDevAdminAction, testAuthorityAction, type IdentityActionState } from './actions';

const IDLE: IdentityActionState = { status: 'idle' };

function Feedback({ state }: { state: IdentityActionState }) {
  if (state.status === 'idle') return null;
  const tone = state.status === 'error' ? 'bg-danger-soft text-danger' : 'bg-raised text-fg';
  return (
    <p role="status" className={`rounded-control px-3 py-2 text-sm ${tone}`}>
      {state.message}
    </p>
  );
}

export function DevAdminProvisionButton() {
  const [pending, start] = useTransition();
  const [state, setState] = useState<IdentityActionState>(IDLE);
  return (
    <div className="space-y-2">
      <Button
        type="button"
        variant="secondary"
        loading={pending}
        onClick={() => start(async () => setState(await provisionDevAdminAction()))}
      >
        <KeyRound className="h-4 w-4" aria-hidden />
        Provisionner le compte admin local
      </Button>
      <p className="text-xs text-muted">
        Réservé à l’environnement de développement. Le mot de passe est lu dans une variable
        fournie hors dépôt ; il n’est ni choisi, ni affiché, ni journalisé ici.
      </p>
      <Feedback state={state} />
    </div>
  );
}

export function AuthorityProbeButton() {
  const [pending, start] = useTransition();
  const [state, setState] = useState<IdentityActionState>(IDLE);
  return (
    <div className="space-y-2">
      <Button
        type="button"
        variant="secondary"
        loading={pending}
        onClick={() => start(async () => setState(await testAuthorityAction()))}
      >
        <RadioTower className="h-4 w-4" aria-hidden />
        Tester la connexion à l’autorité
      </Button>
      <Feedback state={state} />
    </div>
  );
}
