'use client';

import { useEffect, useId, useState, useTransition, type FormEvent, type ReactNode } from 'react';
import { ArrowLeft, ArrowRight, Building2, Check, KeyRound, ShieldCheck, UserRound } from 'lucide-react';
import { Alert, Button, Card, cn } from '@/components/ui';
import { formatSetupCode, isWellFormedSetupCode, SETUP_CODE_LEGACY_LENGTH, SETUP_CODE_LENGTH } from '@/lib/setup-code';
import { completeSetupAction, verifySetupCodeAction } from './actions';

type StepId = 'code' | 'organization' | 'account' | 'review';

const STEPS: Array<{ id: StepId; label: string; icon: typeof KeyRound }> = [
  { id: 'code', label: 'Code', icon: KeyRound },
  { id: 'organization', label: 'Organisation', icon: Building2 },
  { id: 'account', label: 'Compte', icon: UserRound },
  { id: 'review', label: 'Vérification', icon: ShieldCheck },
];

const PASSWORD_MIN = 10;
const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const CODE_EXAMPLE = 'ABCD-EFGH';
const CODE_SHAPE_ERROR = `Le code d’installation compte ${SETUP_CODE_LENGTH} lettres et chiffres, par exemple ${CODE_EXAMPLE}.`;
// Lien affiché par l'installateur : « …/premiere-installation#code=ABCD-EFGH ».
// Ce qui suit le « # » ne quitte jamais le navigateur.
const CODE_IN_LINK = /^#code=([A-Za-z0-9 -]{1,40})$/;
const inputClass = 'w-full h-11 px-3.5 rounded-control border border-line bg-raised text-fg placeholder:text-faint focus:border-primary';

interface Zone { id: string; label: string }

function Field({ label, hint, children }: { label: string; hint?: string; children: (id: string, hintId?: string) => ReactNode }) {
  const id = useId();
  const hintId = hint ? `${id}-aide` : undefined;
  return (
    <div className="space-y-1.5">
      <label htmlFor={id} className="block text-sm font-medium">{label}</label>
      {children(id, hintId)}
      {hint && <p id={hintId} className="text-xs leading-relaxed text-faint">{hint}</p>}
    </div>
  );
}

function Stepper({ current }: { current: number }) {
  return (
    <ol className="flex items-center gap-1.5 sm:gap-2" aria-label="Étapes de la première installation">
      {STEPS.map((step, index) => {
        const done = index < current;
        const active = index === current;
        const Icon = done ? Check : step.icon;
        return (
          <li
            key={step.id}
            className={cn('flex items-center gap-1.5 sm:gap-2', index < STEPS.length - 1 ? 'flex-auto' : 'flex-none')}
            aria-current={active ? 'step' : undefined}
          >
            <span
              className={cn(
                'flex h-8 w-8 shrink-0 items-center justify-center rounded-full border text-xs font-semibold',
                active && 'border-transparent bg-primary text-primary-fg',
                done && 'border-transparent bg-success-soft text-success',
                !active && !done && 'border-line bg-raised text-faint',
              )}
            >
              <Icon className="h-4 w-4" aria-hidden />
            </span>
            <span className={cn('hidden shrink-0 text-xs font-medium sm:block', active ? 'text-fg' : 'text-muted')}>
              {step.label}
              <span className="sr-only">{done ? ' — terminée' : active ? ' — en cours' : ''}</span>
            </span>
            {index < STEPS.length - 1 && <span className="h-px min-w-3 flex-1 bg-line" aria-hidden />}
          </li>
        );
      })}
    </ol>
  );
}

function Recap({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex flex-col gap-0.5 py-2.5 sm:flex-row sm:items-baseline sm:justify-between sm:gap-6">
      <dt className="text-sm text-muted">{label}</dt>
      <dd className="min-w-0 break-words text-sm font-medium sm:text-right">{value}</dd>
    </div>
  );
}

export function SetupWizard({ zones }: { zones: Zone[] }) {
  const [step, setStep] = useState<StepId>('code');
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  const [code, setCode] = useState('');
  const [organizationName, setOrganizationName] = useState('');
  const [schoolHolidaysZone, setSchoolHolidaysZone] = useState('');
  const [firstName, setFirstName] = useState('');
  const [lastName, setLastName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [passwordConfirmation, setPasswordConfirmation] = useState('');

  const current = STEPS.findIndex((candidate) => candidate.id === step);
  const zoneLabel = zones.find((zone) => zone.id === schoolHolidaysZone)?.label ?? 'Aucune';

  function go(next: StepId) {
    setError(null);
    setStep(next);
  }

  function checkCode(candidate: string) {
    if (!isWellFormedSetupCode(candidate)) {
      setError(CODE_SHAPE_ERROR);
      return;
    }
    setError(null);
    startTransition(async () => {
      const result = await verifySetupCodeAction(candidate);
      if (result.ok) setStep('organization');
      else setError(result.error ?? 'Code refusé.');
    });
  }

  // Arrivée par le lien de l'installateur : le code qu'il porte est retiré de la
  // barre d'adresse et de l'historique, puis vérifié comme une saisie. Refusé,
  // il reste affiché dans le champ pour être corrigé. Le lien peut aussi être
  // collé dans un onglet DÉJÀ ouvert sur cette page : le navigateur ne la
  // recharge pas, il signale seulement que la partie après le « # » a changé.
  useEffect(() => {
    function readLink() {
      const match = CODE_IN_LINK.exec(window.location.hash);
      if (!match) return;
      window.history.replaceState(null, '', window.location.pathname + window.location.search);
      // Code déjà accepté : le lien n'a plus rien à apporter.
      if (step !== 'code') return;
      const fromLink = formatSetupCode(match[1]!);
      startTransition(async () => {
        setCode(fromLink);
        if (!isWellFormedSetupCode(fromLink)) {
          setError(CODE_SHAPE_ERROR);
          return;
        }
        setError(null);
        const result = await verifySetupCodeAction(fromLink);
        if (result.ok) setStep('organization');
        else setError(result.error ?? 'Code refusé.');
      });
    }
    readLink();
    window.addEventListener('hashchange', readLink);
    return () => window.removeEventListener('hashchange', readLink);
  }, [step]);

  function submitCode(event: FormEvent) {
    event.preventDefault();
    checkCode(code);
  }

  function submitOrganization(event: FormEvent) {
    event.preventDefault();
    if (organizationName.trim().length < 2) {
      setError('Indiquez le nom de votre organisation (2 caractères au moins).');
      return;
    }
    go('account');
  }

  function submitAccount(event: FormEvent) {
    event.preventDefault();
    if (!firstName.trim() || !lastName.trim()) {
      setError('Indiquez votre prénom et votre nom.');
      return;
    }
    if (!EMAIL_SHAPE.test(email.trim())) {
      setError('Indiquez une adresse email valide : elle servira d’identifiant de connexion.');
      return;
    }
    if (password.length < PASSWORD_MIN) {
      setError(`Le mot de passe doit contenir au moins ${PASSWORD_MIN} caractères.`);
      return;
    }
    if (password !== passwordConfirmation) {
      setError('Les deux mots de passe ne sont pas identiques.');
      return;
    }
    go('review');
  }

  function submitAll(event: FormEvent) {
    event.preventDefault();
    setError(null);
    startTransition(async () => {
      // En cas de succès, l'action redirige vers la connexion : aucun retour.
      const result = await completeSetupAction({
        code, organizationName, schoolHolidaysZone, firstName, lastName, email, password, passwordConfirmation,
      });
      if (result?.error) {
        setError(result.error);
        setStep(result.step);
      }
    });
  }

  return (
    <Card className="space-y-6 p-6 sm:p-8">
      <div className="space-y-4">
        <div className="space-y-1">
          <p className="text-xs font-semibold uppercase tracking-wide text-primary-ink">Première installation</p>
          <h1 className="text-2xl font-semibold tracking-tight">Bienvenue dans Tempo</h1>
        </div>
        <Stepper current={current} />
      </div>

      {error && <Alert level="danger">{error}</Alert>}

      {step === 'code' && (
        <form onSubmit={submitCode} className="space-y-5" noValidate>
          <p className="text-sm leading-relaxed text-muted">
            Tempo vient d’être installé et n’a encore aucun compte. Pour prouver que c’est bien vous qui
            l’installez, saisissez le code affiché à la fin du script d’installation.
          </p>
          <Field
            label="Code d’installation"
            hint={`${SETUP_CODE_LENGTH} lettres et chiffres, affichés à la fin de l’installation, par exemple ${CODE_EXAMPLE}. Le lien affiché par l’installateur le remplit tout seul.`}
          >
            {(id, hintId) => (
              <input
                id={id}
                aria-describedby={hintId}
                value={code}
                onChange={(event) => setCode(formatSetupCode(event.target.value).slice(0, SETUP_CODE_LEGACY_LENGTH + 3))}
                autoComplete="off"
                autoCapitalize="characters"
                autoCorrect="off"
                spellCheck={false}
                required
                placeholder={CODE_EXAMPLE}
                className={cn(inputClass, 'font-mono tracking-[0.12em]')}
              />
            )}
          </Field>
          <Button type="submit" size="lg" loading={pending} className="w-full">
            Continuer
            <ArrowRight className="h-4 w-4" aria-hidden />
          </Button>
        </form>
      )}

      {step === 'organization' && (
        <form onSubmit={submitOrganization} className="space-y-5" noValidate>
          <p className="text-sm leading-relaxed text-muted">
            Le nom de l’organisation apparaît dans l’application et dans les documents exportés.
            Vous pourrez le modifier plus tard dans l’administration.
          </p>
          <Field label="Nom de l’organisation">
            {(id) => (
              <input
                id={id}
                value={organizationName}
                onChange={(event) => setOrganizationName(event.target.value)}
                autoComplete="organization"
                maxLength={120}
                required
                placeholder="Par exemple : Atelier Dupont"
                className={inputClass}
              />
            )}
          </Field>
          <Field
            label="Zone de vacances scolaires"
            hint="Affiche les vacances scolaires dans les calendriers. Laissez « Aucune » pour ne pas les afficher."
          >
            {(id, hintId) => (
              <select
                id={id}
                aria-describedby={hintId}
                value={schoolHolidaysZone}
                onChange={(event) => setSchoolHolidaysZone(event.target.value)}
                className={inputClass}
              >
                <option value="">Aucune</option>
                {zones.map((zone) => <option key={zone.id} value={zone.id}>{zone.label}</option>)}
              </select>
            )}
          </Field>
          <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-between">
            <Button type="button" variant="ghost" size="lg" onClick={() => go('code')}>
              <ArrowLeft className="h-4 w-4" aria-hidden />
              Retour
            </Button>
            <Button type="submit" size="lg">
              Continuer
              <ArrowRight className="h-4 w-4" aria-hidden />
            </Button>
          </div>
        </form>
      )}

      {step === 'account' && (
        <form onSubmit={submitAccount} className="space-y-5" noValidate>
          <p className="text-sm leading-relaxed text-muted">
            Ce premier compte administre Tempo : il crée les équipes, invite les collègues et règle les droits.
          </p>
          <div className="grid gap-5 sm:grid-cols-2">
            <Field label="Prénom">
              {(id) => (
                <input id={id} value={firstName} onChange={(event) => setFirstName(event.target.value)} autoComplete="given-name" maxLength={80} required className={inputClass} />
              )}
            </Field>
            <Field label="Nom">
              {(id) => (
                <input id={id} value={lastName} onChange={(event) => setLastName(event.target.value)} autoComplete="family-name" maxLength={80} required className={inputClass} />
              )}
            </Field>
          </div>
          <Field label="Adresse email" hint="C’est votre identifiant de connexion.">
            {(id, hintId) => (
              <input
                id={id}
                aria-describedby={hintId}
                type="email"
                value={email}
                onChange={(event) => setEmail(event.target.value)}
                autoComplete="username"
                autoCapitalize="none"
                spellCheck={false}
                maxLength={200}
                required
                placeholder="prenom.nom@entreprise.fr"
                className={inputClass}
              />
            )}
          </Field>
          <Field label="Mot de passe" hint={`Au moins ${PASSWORD_MIN} caractères. Personne d’autre ne le connaîtra : il n’est écrit nulle part.`}>
            {(id, hintId) => (
              <input id={id} aria-describedby={hintId} type="password" value={password} onChange={(event) => setPassword(event.target.value)} autoComplete="new-password" maxLength={200} required className={inputClass} />
            )}
          </Field>
          <Field label="Confirmez le mot de passe">
            {(id) => (
              <input id={id} type="password" value={passwordConfirmation} onChange={(event) => setPasswordConfirmation(event.target.value)} autoComplete="new-password" maxLength={200} required className={inputClass} />
            )}
          </Field>
          <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-between">
            <Button type="button" variant="ghost" size="lg" onClick={() => go('organization')}>
              <ArrowLeft className="h-4 w-4" aria-hidden />
              Retour
            </Button>
            <Button type="submit" size="lg">
              Continuer
              <ArrowRight className="h-4 w-4" aria-hidden />
            </Button>
          </div>
        </form>
      )}

      {step === 'review' && (
        <form onSubmit={submitAll} className="space-y-5" noValidate>
          <p className="text-sm leading-relaxed text-muted">
            Relisez avant de créer votre espace. Après cette étape, l’assistant se ferme définitivement.
          </p>
          <dl className="divide-y divide-line rounded-control border border-line bg-sunken px-4">
            <Recap label="Organisation" value={organizationName.trim()} />
            <Recap label="Vacances scolaires" value={zoneLabel} />
            <Recap label="Administrateur" value={`${firstName.trim()} ${lastName.trim()}`} />
            <Recap label="Identifiant de connexion" value={email.trim().toLowerCase()} />
            <Recap label="Mot de passe" value="Celui que vous venez de choisir" />
          </dl>
          <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-between">
            <Button type="button" variant="ghost" size="lg" onClick={() => go('account')} disabled={pending}>
              <ArrowLeft className="h-4 w-4" aria-hidden />
              Retour
            </Button>
            <Button type="submit" size="lg" loading={pending}>
              Créer mon espace Tempo
              <Check className="h-4 w-4" aria-hidden />
            </Button>
          </div>
        </form>
      )}
    </Card>
  );
}
