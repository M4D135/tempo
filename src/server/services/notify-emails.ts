// Compose les emails transactionnels liés aux notifications : sujets et
// corps en français, liens vers la demande, et — pour les pré-validations —
// des liens d’action en un clic signés (voir one-click.ts). Le texte reste
// simple (pas de HTML) : lisible partout, léger, sobre.

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { EmailOutbox, Prisma } from '@/generated/prisma/client';
import type { MailInput } from './email';
import { enqueueEmail } from './email-outbox';

const ACTION_TTL_MS = 72 * 60 * 60 * 1000; // 3 jours
const MIN_ACTION_SECRET_BYTES = 32;
// En développement local uniquement, conserver un secret aléatoire pour toute
// la durée du processus évite un littéral public tout en gardant les liens
// testables. PROD et staging exigent toujours une configuration explicite.
const DEVELOPMENT_ACTION_SECRET = randomBytes(MIN_ACTION_SECRET_BYTES).toString('base64url');

function baseUrl(): string {
  return (process.env.APP_BASE_URL || 'http://127.0.0.1:3000').replace(/\/+$/, '');
}

function secret(): string {
  const configured = process.env.MAIL_ACTION_SECRET?.trim();
  if (configured && Buffer.byteLength(configured, 'utf8') >= MIN_ACTION_SECRET_BYTES) {
    return configured;
  }

  const environment = process.env.TEMPO_ENV?.trim().toLowerCase();
  const isLocalDevelopment = environment === 'dev'
    || (!environment && process.env.NODE_ENV !== 'production');
  if (isLocalDevelopment) return DEVELOPMENT_ACTION_SECRET;

  throw new Error(
    `MAIL_ACTION_SECRET doit contenir au moins ${MIN_ACTION_SECRET_BYTES} octets en production et staging.`,
  );
}

export type OneClickAction = 'approve' | 'reject';

export interface OneClickToken {
  requestId: string;
  approverId: string;
  version: number;
  action: OneClickAction;
  exp: number;
}

/** Constat X7 : environnement d'émission signé dans le jeton. Un jeton DEV ou
 * staging est refusé en PROD (et réciproquement), même si le secret est commun
 * aux trois environnements. Un ancien jeton sans environnement est refusé. */
function tokenEnvironment(): string {
  return process.env.TEMPO_ENV?.trim().toLowerCase() || (process.env.NODE_ENV === 'production' ? 'prod' : 'dev');
}

function sign(payload: string): string {
  return createHmac('sha256', secret()).update(payload).digest('base64url');
}

export function forgeOneClickToken(input: Omit<OneClickToken, 'exp'>, now = Date.now()): string {
  const body = Buffer.from(
    JSON.stringify({ ...input, env: tokenEnvironment(), exp: now + ACTION_TTL_MS }),
    'utf8',
  ).toString('base64url');
  return `${body}.${sign(body)}`;
}

export function readOneClickToken(token: string, now = Date.now()): OneClickToken | null {
  const [body, signature] = token.split('.');
  if (!body || !signature) return null;
  const expected = sign(body);
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as OneClickToken & { env?: unknown };
    if (parsed.env !== tokenEnvironment()) return null;
    if (typeof parsed.exp !== 'number' || parsed.exp < now) return null;
    if (parsed.action !== 'approve' && parsed.action !== 'reject') return null;
    return parsed;
  } catch {
    return null;
  }
}

/** L'événement email est durable dans la transaction de la demande. */
export async function emailApprovalRequested(params: {
  organizationId: string;
  userId: string;
  requestId: string;
  version: number;
  sourceKey: string;
}, tx: Prisma.TransactionClient): Promise<void> {
  await enqueueEmail({
    organizationId: params.organizationId,
    userId: params.userId,
    sourceKey: params.sourceKey,
    eventType: 'approval_requested',
    requestId: params.requestId,
    requestVersion: params.version,
    actionUrl: `/validations/${params.requestId}`,
  }, tx);
}

export async function emailDecision(params: {
  organizationId: string;
  userId: string;
  requestId: string;
  version: number;
  sourceKey: string;
  eventType: 'request_approved' | 'request_rejected' | 'changes_requested';
}, tx: Prisma.TransactionClient): Promise<void> {
  await enqueueEmail({
    organizationId: params.organizationId,
    userId: params.userId,
    sourceKey: params.sourceKey,
    eventType: params.eventType,
    requestId: params.requestId,
    requestVersion: params.version,
    actionUrl: `/demandes/${params.requestId}`,
  }, tx);
}

/** Composition après commit et revalidation du destinataire. Les détails privés
 * restent dans Tempo ; aucun commentaire ni motif RH n'est envoyé par email. */
export function composeOutboxMail(row: EmailOutbox, to: string, now = Date.now()): MailInput {
  const subjects: Record<string, string> = {
    approval_requested: 'Une demande attend votre pré-validation',
    request_approved: 'Votre demande est pré-validée dans Tempo',
    request_rejected: 'Votre demande n’a pas été pré-validée',
    changes_requested: 'Des modifications sont demandées',
  };
  const subject = subjects[row.eventType] ?? 'Un rappel vous attend dans Tempo';
  const lines = ['Bonjour,', '', subject + '.', '', 'Consulter les détails dans Tempo :', `${baseUrl()}${row.actionUrl}`];
  if (row.eventType === 'approval_requested' && row.requestId && row.requestVersion !== null) {
    for (const action of ['approve', 'reject'] as const) {
      const token = forgeOneClickToken({ requestId: row.requestId, approverId: row.userId,
        version: row.requestVersion, action }, now);
      lines.push('', action === 'approve' ? 'Ouvrir la confirmation de pré-validation :' : 'Ouvrir la confirmation de refus :',
        `${baseUrl()}/api/v1/decisions/one-click?token=${token}`);
    }
    lines.push('', 'Ces liens de confirmation expirent dans 3 jours.');
  }
  if (row.eventType === 'request_approved') {
    lines.push('', 'La décision définitive reste dans l’outil officiel RH.');
  }
  lines.push('', '— Tempo');
  return { to, subject, text: lines.join('\n'), messageId: `<tempo-${row.id}@tempo.local>` };
}
