import { describe, expect, it } from 'vitest';
import { assertResetBackup, assertResetProofFresh, resetUrlTarget, resetSecondConfirmation, type ResetOperation, type VerifiedResetBackup } from '@/server/domain/environment-reset';

describe('frontières pures de remise à zéro', () => {
  it.each(['postgresql://u:p@evil/tempo_prod','postgresql://u:p@127.0.0.1/tempo_prod?host=elsewhere','postgresql://u:p@127.0.0.1/%zz','postgresql://u:p@127.0.0.1/tempo_dev','postgresql://u:p@127.0.0.1/tempo_private_test'])(
    'PROD refuse toute cible ambiguë ou incorrecte : %s', (url) => { expect(() => resetUrlTarget(url,'prod')).toThrow(); });
  it('la garde PROD réelle exige tempo_prod et une URL loopback sans options', () => {
    expect(resetUrlTarget('postgresql://u:p@127.0.0.1:5432/tempo_prod','prod')).toMatchObject({ databaseName: 'tempo_prod', environment: 'prod', port: 5432 });
    expect(() => resetUrlTarget('postgresql://u:p@127.0.0.1/tempo_prod','unknown')).toThrow();
  });
  it('fraîcheur strictement bornée avant consommation, y compris horloge reculée', () => {
    expect(() => assertResetProofFresh(1000,6000)).not.toThrow();
    expect(() => assertResetProofFresh(1000,6001)).toThrow();
    expect(() => assertResetProofFresh(1000,999)).toThrow();
  });
  it('confirmation exacte et conservation90jours depuis vérification, pas depuis chaque relecture', () => {
    const now = Date.now();
    const op: ResetOperation = { requestId:'operation',status:'prepared',actorId:'actor',organizationId:'org',target:{environment:'prod',databaseName:'tempo_prod',databaseOid:'42',serverAddress:'127.0.0.1',serverPort:5432},planDigest:'a'.repeat(64),schemaDigest:'b'.repeat(64),release:'c'.repeat(40),expiresAt:new Date(now+60000).toISOString(),completedAt:null,identityEffect:'host',restoreReceiptSha256:null };
    expect(resetSecondConfirmation(op.target)).toBe('REINITIALISER prod:tempo_prod');
    const receipt: VerifiedResetBackup = { operationId:op.requestId,requestId:op.requestId,environment:'prod',database:'tempo_prod',databaseOid:'42',actorId:'actor',organizationId:'org',planDigest:op.planDigest,schemaDigest:op.schemaDigest,release:op.release,databaseDumpSha256:'d'.repeat(64),uploadsSha256:'e'.repeat(64),restoreReceiptSha256:'f'.repeat(64),verifiedAt:new Date(now).toISOString(),retentionUntil:new Date(now+90*86400_000).toISOString() };
    expect(() => assertResetBackup(receipt,op,now+1000)).not.toThrow();
    expect(() => assertResetBackup({...receipt,retentionUntil:new Date(now+89*86400_000).toISOString()},op,now+1000)).toThrow();
    expect(() => assertResetBackup({...receipt,verifiedAt:new Date(now+10000).toISOString()},op,now)).toThrow();
  });
});
