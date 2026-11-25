'use server';

import { redirect } from 'next/navigation';
import { checkRateLimit, clientIp } from '@/server/auth';
import { firstRunSetupSchema, isWellFormedSetupCode, SETUP_CODE_INPUT_MAX } from '@/server/domain/first-run-setup';
import { completeFirstRunSetup, verifyFirstRunCode } from '@/server/services/first-run-setup';

export interface SetupCodeState {
  ok: boolean;
  error?: string;
}

export interface SetupResult {
  error: string;
  /** Étape de l'assistant à rouvrir pour corriger. */
  step: 'code' | 'organization' | 'account';
}

const TOO_MANY = 'Trop de tentatives depuis cette adresse. Patientez un quart d’heure, puis recommencez.';
const BAD_CODE = 'Ce code n’est pas celui de cette installation. Vérifiez-le dans le terminal où Tempo a été installé.';
const CLOSED = 'La première installation est déjà terminée sur cette instance. Ouvrez la page de connexion.';

/** Plafond par adresse : c'est lui qui rend un code court impossible à deviner
 *  (dix essais par quart d'heure, pour environ 850 milliards de codes). */
async function allowed(): Promise<boolean> {
  return checkRateLimit(`first-run:${await clientIp()}`);
}

export async function verifySetupCodeAction(code: unknown): Promise<SetupCodeState> {
  if (!(await allowed())) return { ok: false, error: TOO_MANY };
  if (typeof code !== 'string' || code.length > SETUP_CODE_INPUT_MAX || !isWellFormedSetupCode(code)) {
    return { ok: false, error: 'Le code d’installation compte 8 lettres et chiffres, par exemple ABCD-EFGH.' };
  }
  return (await verifyFirstRunCode(code)) ? { ok: true } : { ok: false, error: BAD_CODE };
}

const STEP_BY_FIELD: Record<string, SetupResult['step']> = {
  code: 'code',
  organizationName: 'organization',
  schoolHolidaysZone: 'organization',
};

/** Crée l'organisation et son administrateur, puis conduit à la connexion.
 *  Rien n'est renvoyé en cas de succès : la navigation est la réponse. */
export async function completeSetupAction(input: unknown): Promise<SetupResult> {
  if (!(await allowed())) return { error: TOO_MANY, step: 'code' };
  const parsed = firstRunSetupSchema.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const field = typeof issue?.path[0] === 'string' ? issue.path[0] : '';
    return { error: issue?.message ?? 'Saisie invalide.', step: STEP_BY_FIELD[field] ?? 'account' };
  }
  const outcome = await completeFirstRunSetup(parsed.data);
  if (!outcome.ok) {
    return outcome.reason === 'code' ? { error: BAD_CODE, step: 'code' } : { error: CLOSED, step: 'code' };
  }
  redirect('/login?installation=terminee');
}
