import { createHash, timingSafeEqual } from 'node:crypto';
import { DomainError } from '@/server/services/errors';

export const RESET_VALIDITY_SECONDS = 900;
export type ResetActor = { id: string; organizationId: string };
export type ResetIdentityEffect = 'local' | 'client' | 'host';
export type ResetPhase = 'prepared' | 'expired' | 'cancelled' | 'database_reset_uploads_pending' | 'completed';
export interface ResetPhysicalTarget {
  environment: 'dev' | 'staging' | 'prod'; databaseName: string; databaseOid: string;
  serverAddress: string; serverPort: number;
}
export interface ResetInspection {
  readiness: 'ready' | 'disabled'; disabledReason: string | null;
  target: { environment: 'dev' | 'staging' | 'prod'; databaseName: string; organizationId: string; organizationLabel: string };
  retainedAdmin: { id: string; login: string; displayName: string };
  counts: { users: number; activity: number; files: number | null; identitySubjects: number };
  identityEffect: ResetIdentityEffect; planDigest: string; firstConfirmation: string; validitySeconds: number;
}
export interface ResetOperation {
  requestId: string; status: ResetPhase; actorId: string; organizationId: string;
  target: ResetPhysicalTarget; planDigest: string; schemaDigest: string; release: string;
  expiresAt: string; completedAt: string | null; identityEffect: ResetIdentityEffect;
  restoreReceiptSha256: string | null;
}
export interface VerifiedResetBackup {
  operationId: string; requestId: string; environment: string; database: string; databaseOid: string;
  organizationId: string; actorId: string; release: string; schemaDigest: string; planDigest: string;
  databaseDumpSha256: string; uploadsSha256: string; restoreReceiptSha256: string;
  verifiedAt: string; retentionUntil: string;
}
export type ResetExecutionInput = { requestId: string; nonce: string; confirmation: string };
export const resetDigest = (text: string) => createHash('sha256').update(text).digest('hex');
export const resetFail = (code: string, message: string, status: 400 | 409 | 403 | 404 | 422 | 503 = 409): never => { throw new DomainError(code, message, status); };
export function digestEquals(a: string, b: string): boolean {
  return /^[a-f0-9]{64}$/.test(a) && /^[a-f0-9]{64}$/.test(b) && timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}
export function resetConfirmToken(environment: string, databaseName: string): string { return `${environment}:${databaseName}`; }
export function resetSecondConfirmation(target: Pick<ResetPhysicalTarget, 'environment' | 'databaseName'>): string {
  return `REINITIALISER ${resetConfirmToken(target.environment, target.databaseName)}`;
}
/** La cible runtime est stricte. Les tests injectent un vrai client privé ; aucun
 * drapeau de test n'élargit la garde utilisée par l'application ou la CLI. */
export function resetUrlTarget(url: string, environment: string) {
  let parsed: URL;
  try { parsed = new URL(url); } catch { return resetFail('reset_target', 'Cible PostgreSQL invalide.'); }
  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  let databaseName: string;
  try { databaseName = decodeURIComponent(parsed.pathname.slice(1)); } catch { return resetFail('reset_target', 'Nom de base invalide.'); }
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol) || !['127.0.0.1', 'localhost', '::1'].includes(host)
    || parsed.search || parsed.hash || !/^[a-zA-Z0-9_]+$/.test(databaseName)
    || !['dev', 'staging', 'prod'].includes(environment)) return resetFail('reset_target', 'Cible locale explicite sans option URI requise.');
  const expected = `tempo_${environment}`;
  if (databaseName !== expected && !(environment === 'dev' && databaseName.startsWith('tempo_') && databaseName.endsWith('_test'))) {
    return resetFail('reset_target', 'La base ne correspond pas à l’environnement serveur.');
  }
  return { databaseName, host, port: Number(parsed.port || 5432), environment: environment as ResetPhysicalTarget['environment'] };
}
export function assertResetBackup(backup: VerifiedResetBackup, op: ResetOperation, now = Date.now()): void {
  const verified = Date.parse(backup.verifiedAt), retention = Date.parse(backup.retentionUntil);
  if (backup.operationId !== op.requestId || backup.requestId !== op.requestId || backup.environment !== op.target.environment
    || backup.database !== op.target.databaseName || String(backup.databaseOid) !== op.target.databaseOid
    || backup.organizationId !== op.organizationId || backup.actorId !== op.actorId || backup.release !== op.release
    || backup.schemaDigest !== op.schemaDigest || backup.planDigest !== op.planDigest
    || ![backup.databaseDumpSha256, backup.uploadsSha256, backup.restoreReceiptSha256].every((v) => /^[a-f0-9]{64}$/.test(v))
    || !Number.isFinite(verified) || verified > now || verified < now - RESET_VALIDITY_SECONDS * 1000
    || !Number.isFinite(retention) || retention < verified + 90 * 86400_000) {
    resetFail('reset_backup', 'La sauvegarde restaurée ne correspond pas exactement à cette opération.');
  }
}

export function assertResetProofFresh(verifiedAt: number, now = Date.now()): void {
  if (verifiedAt > now || now - verifiedAt > 5000) resetFail('reset_proof', 'Preuve trop ancienne après attente des verrous.');
}
