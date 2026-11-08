import { createHash } from 'node:crypto';
import { Prisma } from '@/generated/prisma/client';
import type { SafeUser } from '@/server/auth';
import { db } from '@/server/db';
import { getFreshEffectivePermissions } from '@/server/acl/engine';
import { todayISO } from '@/lib/dates';
import { accrualCatchupMonths, ACCRUAL_CATCHUP_MAX_ROWS, type AccrualCatchupInput } from '@/server/domain/accrual';
import { creditMonthlyAccrual, inspectMonthlyAccrual, type AccrualPreviewRow } from './accrual-entry';
import { audit } from './audit';
import { conflict, DomainError, forbidden, notFound } from './errors';
import { withSerializable } from './transactions';

async function assertOperator(actor: SafeUser) {
  const current = await db.user.findFirst({ where: { id: actor.id, organizationId: actor.organizationId, status: 'ACTIVE', deletedAt: null }, select: { id: true } });
  if (!current || !(await getFreshEffectivePermissions(actor.id))?.has('accrual.manage')) throw forbidden('Le rattrapage demande le droit de gérer les acquisitions.');
}
export function accrualEnvironment() { return ['dev', 'staging', 'prod'].includes(process.env.TEMPO_ENV ?? '') ? process.env.TEMPO_ENV! : 'inconnu'; }

export async function previewAccrualCatchup(actor: SafeUser, input: AccrualCatchupInput) {
  await assertOperator(actor);
  const organization = await db.organization.findUniqueOrThrow({ where: { id: actor.organizationId }, select: { timezone: true } });
  let months: string[];
  try { months = accrualCatchupMonths(input, todayISO(organization.timezone).slice(0, 7)); }
  catch (error) { throw new DomainError('invalid_accrual_range', (error as Error).message); }
  const users = await db.user.findMany({ where: { organizationId: actor.organizationId, ...(input.userId ? { id: input.userId } : { status: 'ACTIVE', deletedAt: null }) }, select: { id: true }, orderBy: { id: 'asc' }, take: ACCRUAL_CATCHUP_MAX_ROWS + 1 });
  const types = await db.leaveType.findMany({ where: { organizationId: actor.organizationId, ...(input.leaveTypeId ? { id: input.leaveTypeId } : { active: true, policies: { some: { active: true, accrualRate: { not: null } } } }) }, select: { id: true }, orderBy: { id: 'asc' }, take: ACCRUAL_CATCHUP_MAX_ROWS + 1 });
  if (input.userId && !users.length || input.leaveTypeId && !types.length) throw notFound('Sélection d’acquisition');
  if (users.length * types.length * months.length > ACCRUAL_CATCHUP_MAX_ROWS) throw new DomainError('accrual_range_too_large', 'L’aperçu est limité à 500 lignes. Réduisez les mois ou sélectionnez une personne et un type.');
  const rows: AccrualPreviewRow[] = [];
  // Une transaction de lecture cohérente, sans création de compte ni d’audit.
  await db.$transaction(async (tx) => {
    for (const month of months) for (const user of users) for (const type of types) rows.push(await inspectMonthlyAccrual(tx,
      { organizationId: actor.organizationId, userId: user.id, leaveTypeId: type.id, effectiveDate: `${month}-01` }));
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 45_000 });
  const environment = accrualEnvironment();
  const hash = createHash('sha256').update(JSON.stringify({ organizationId: actor.organizationId, actorId: actor.id, environment, input,
    rows: rows.map((row) => row.fingerprint) })).digest('hex');
  const ready = rows.filter((row) => row.status === 'READY');
  return { hash, environment, rows, summary: { ready: ready.length, days: ready.reduce((sum, row) => sum + row.quantity, 0),
    alreadyPosted: rows.filter((row) => row.status === 'ALREADY_POSTED').length, excluded: rows.filter((row) => !['READY', 'ALREADY_POSTED'].includes(row.status)).length } };
}
export type AccrualCatchupPreview = Awaited<ReturnType<typeof previewAccrualCatchup>>;

export async function applyAccrualCatchup(actor: SafeUser, input: AccrualCatchupInput, approval: { hash: string; environment: string; confirmed: boolean }) {
  if (approval.confirmed !== true) throw new DomainError('confirmation_required', 'Confirmez les droits à rattraper après avoir vérifié l’aperçu.');
  const environment = accrualEnvironment();
  if (environment === 'inconnu' || approval.environment !== environment) throw new DomainError('wrong_environment', 'L’environnement a changé ou n’est pas identifié. Recalculez l’aperçu.');
  const preview = await previewAccrualCatchup(actor, input);
  if (!/^[a-f0-9]{64}$/.test(approval.hash) || preview.hash !== approval.hash) throw conflict('accrual_preview_changed', 'La sélection ou les règles ont changé. Recalculez l’aperçu.');
  const result = { posted: 0, alreadyPosted: 0, excluded: 0, failed: 0, failedRows: [] as { userId: string; leaveTypeId: string; month: string; code: string; userName: string; leaveTypeLabel: string }[] };
  for (const row of preview.rows) {
    if (row.status === 'ALREADY_POSTED') { result.alreadyPosted++; continue; }
    if (row.status !== 'READY') { result.excluded++; continue; }
    try {
      await assertOperator(actor);
      let status: Awaited<ReturnType<typeof creditMonthlyAccrual>> | undefined;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          status = await withSerializable((tx) => creditMonthlyAccrual(tx, { organizationId: actor.organizationId, userId: row.userId, leaveTypeId: row.leaveTypeId, effectiveDate: row.effectiveDate },
            { expectedFingerprint: row.fingerprint, actorId: actor.id }));
          break;
        } catch (error) {
          // Rejouer hors transaction avortée : compte ou crédit créé simultanément.
          if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002' || attempt === 1) throw error;
        }
      }
      if (status === 'POSTED') result.posted++;
      else if (status === 'ALREADY_POSTED') result.alreadyPosted++;
      else result.excluded++;
    } catch (error) {
      result.failed++;
      result.failedRows.push({ userId: row.userId, leaveTypeId: row.leaveTypeId, month: row.month, userName: row.userName, leaveTypeLabel: row.leaveTypeLabel, code: error instanceof DomainError ? error.code : 'account_failed' });
    }
  }
  await audit({ organizationId: actor.organizationId, actorId: actor.id, action: 'balance.accrual_catchup', subjectType: 'organization', subjectId: actor.organizationId,
    data: { fromMonth: input.fromMonth, toMonth: input.toMonth, posted: result.posted, alreadyPosted: result.alreadyPosted, excluded: result.excluded, failed: result.failed } });
  return result;
}
