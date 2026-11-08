import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';

const mocks = vi.hoisted(() => ({
  requireUser: vi.fn(), requirePageUser: vi.fn(), findFirst: vi.fn(),
  inspect: vi.fn(), prepare: vi.fn(), cancel: vi.fn(), status: vi.fn(), audit: vi.fn(),
  redirect: vi.fn((path: string) => { throw new Error(`redirect:${path}`); }),
}));
vi.mock('@/server/auth', () => ({
  requireUser: mocks.requireUser, requirePageUser: mocks.requirePageUser,
  AuthError: class extends Error { constructor(public status: number, message: string) { super(message); } },
}));
vi.mock('@/server/services/audit', () => ({ audit: mocks.audit }));
vi.mock('@/server/db', () => ({ db: { user: { findFirst: mocks.findFirst } } }));
vi.mock('@/server/services/environment-reset', () => ({
  inspectEnvironmentReset: mocks.inspect, prepareEnvironmentReset: mocks.prepare,
  cancelEnvironmentReset: mocks.cancel, getEnvironmentResetStatus: mocks.status,
}));
vi.mock('next/navigation', () => ({ redirect: mocks.redirect, useRouter: () => ({ replace: vi.fn(), refresh: vi.fn() }) }));

import { AuthError } from '@/server/auth';
import { DomainError } from '@/server/services/errors';
import { cancelResetAction, prepareResetAction, resetStatusAction } from '@/app/(app)/admin/systeme/actions';
import EnvironmentResetPage from '@/app/(app)/admin/systeme/page';

const actor = { id: 'actor-current', organizationId: 'organization-current' };
const requestId = 'request-fixture-123';
const nonce = 'synthetic-nonce-private';
const expiresAt = '2099-01-01T12:15:00.000Z';
const inspection = {
  readiness: 'disabled' as const, disabledReason: 'La préparation est désactivée par l’exploitant.',
  target: { environment: 'dev', databaseName: 'tempo_fixture_test', organizationId: actor.organizationId, organizationLabel: 'Organisation de test' },
  retainedAdmin: { id: actor.id, login: 'admin@example.test', displayName: 'Camille Admin' },
  counts: { users: 2, activity: 5, files: 1, identitySubjects: 0 },
  identityEffect: 'local', planDigest: 'a'.repeat(64), firstConfirmation: 'dev:tempo_fixture_test', validitySeconds: 900,
};
function form() {
  const data = new FormData();
  data.set('password', 'synthetic-current-password');
  data.set('confirmation', inspection.firstConfirmation);
  data.set('planDigest', inspection.planDigest);
  return data;
}
function publicStatus(status = 'prepared') { return { requestId, status, expiresAt, completedAt: null }; }

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireUser.mockResolvedValue({ ...actor, isSuperAdmin: true });
  mocks.requirePageUser.mockResolvedValue({ ...actor, isSuperAdmin: true });
  mocks.findFirst.mockResolvedValue(actor);
  mocks.inspect.mockResolvedValue(inspection);
  mocks.prepare.mockResolvedValue({ ...inspection, requestId, expiresAt, nonce, privateProof: 'must-not-serialize' });
  mocks.status.mockResolvedValue({ ...publicStatus(), nonce, privateProof: 'must-not-serialize' });
  mocks.cancel.mockResolvedValue(undefined);
  mocks.audit.mockResolvedValue(undefined);
});

describe('reset preparation actions — authenticated, bounded, non-destructive', () => {
  it.each(['prepare', 'cancel', 'status'] as const)('requires an authenticated session for %s', async (entry) => {
    mocks.requireUser.mockRejectedValue(new AuthError(401, 'Connectez-vous pour continuer.'));
    const result = await (entry === 'prepare' ? prepareResetAction(form()) : entry === 'cancel' ? cancelResetAction(requestId) : resetStatusAction(requestId));
    expect(result).toEqual({ ok: false, error: 'Connectez-vous pour continuer.', reauthenticate: true });
    expect(mocks.findFirst).not.toHaveBeenCalled();
    expect(mocks.prepare).not.toHaveBeenCalled(); expect(mocks.cancel).not.toHaveBeenCalled(); expect(mocks.status).not.toHaveBeenCalled();
  });

  it.each(['prepare', 'cancel', 'status'] as const)('freshly checks ACTIVE, nondeleted super-admin and tenant for %s', async (entry) => {
    mocks.findFirst.mockResolvedValue(null);
    const result = await (entry === 'prepare' ? prepareResetAction(form()) : entry === 'cancel' ? cancelResetAction(requestId) : resetStatusAction(requestId));
    expect(result.ok).toBe(false);
    expect(mocks.findFirst).toHaveBeenCalledWith({
      where: { id: actor.id, organizationId: actor.organizationId, isSuperAdmin: true, status: 'ACTIVE', deletedAt: null },
      select: { id: true, organizationId: true },
    });
    expect(mocks.prepare).not.toHaveBeenCalled(); expect(mocks.cancel).not.toHaveBeenCalled(); expect(mocks.status).not.toHaveBeenCalled();
  });

  it('ignores forged target, actor, tenant, retained administrator and backup claims', async () => {
    const data = form();
    for (const key of ['actorId', 'organizationId', 'database', 'environment', 'retainedAdminId', 'backupVerified']) data.set(key, 'forged');
    const result = await prepareResetAction(data);
    expect(mocks.prepare).toHaveBeenCalledWith({ actor, password: 'synthetic-current-password', confirmation: inspection.firstConfirmation, expectedPlanDigest: inspection.planDigest });
    expect(result).toEqual({ ok: true, data: { requestId, expiresAt, nonce } });
    expect(JSON.stringify(result)).not.toContain('synthetic-current-password');
    expect(JSON.stringify(result)).not.toContain('privateProof');
  });

  it.each(['missing', 'duplicate', 'oversized', 'file'] as const)('rejects %s password before preparation', async (kind) => {
    const data = form();
    if (kind === 'missing') data.delete('password');
    if (kind === 'duplicate') data.append('password', 'another-value');
    if (kind === 'oversized') data.set('password', 'x'.repeat(201));
    if (kind === 'file') data.set('password', new Blob(['not-a-password']), 'unexpected.txt');
    expect((await prepareResetAction(data)).ok).toBe(false);
    expect(mocks.prepare).not.toHaveBeenCalled();
    expect(mocks.audit).toHaveBeenCalledWith({ organizationId: actor.organizationId, actorId: actor.id,
      action: 'environment.reset_refused', subjectType: 'organization', subjectId: actor.organizationId,
      data: { code: 'reset_form_invalid' } });
  });

  it.each(['reset_confirmation', 'reset_stale_plan', 'reset_authentication', 'reset_rate_limit'])('returns controlled core failure %s without suggesting success', async (code) => {
    mocks.prepare.mockRejectedValue(new DomainError(code, 'Préparation refusée. Vérifiez votre saisie et actualisez l’aperçu.', 409));
    expect(await prepareResetAction(form())).toEqual({ ok: false, error: 'Préparation refusée. Vérifiez votre saisie et actualisez l’aperçu.' });
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it('never exposes an unexpected database/OS error', async () => {
    mocks.prepare.mockRejectedValue(new Error('postgresql://private:secret@127.0.0.1/tempo_prod nonce=private-token'));
    const result = await prepareResetAction(form());
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toMatch(/postgresql|private|127\.0|nonce|secret/);
  });

  it('cancellation and status are actor scoped and never return the nonce again', async () => {
    mocks.status.mockResolvedValue({ ...publicStatus('cancelled'), nonce, privateProof: 'private' });
    expect(await cancelResetAction(requestId)).toEqual({ ok: true, data: publicStatus('cancelled') });
    expect(mocks.cancel).toHaveBeenCalledWith({ actor, requestId });
    expect(mocks.status).toHaveBeenCalledWith({ actor, requestId });
    expect(await resetStatusAction(requestId)).toEqual({ ok: true, data: publicStatus('cancelled') });
  });

  it('does not disclose a foreign or unknown operation and refuses an invalid reference', async () => {
    mocks.status.mockRejectedValue(new DomainError('reset_not_found', 'Préparation introuvable.', 404));
    expect(await resetStatusAction('foreign-request-123')).toEqual({ ok: false, error: 'Préparation introuvable.' });
    expect(mocks.status).toHaveBeenCalledWith({ actor, requestId: 'foreign-request-123' });
    mocks.status.mockClear();
    expect((await resetStatusAction('../private')).ok).toBe(false);
    expect(mocks.status).not.toHaveBeenCalled();
  });
});

describe('reset page — read-only and freshly authorized', () => {
  it('redirects a revoked/demoted account before inspecting the environment', async () => {
    mocks.findFirst.mockResolvedValue(null);
    await expect(EnvironmentResetPage()).rejects.toThrow('redirect:/accueil');
    expect(mocks.inspect).not.toHaveBeenCalled();
  });

  it('renders the disabled preparation with no secret or mutation on load', async () => {
    mocks.inspect.mockResolvedValue({ ...inspection, nonce, connectionUrl: 'postgresql://secret', retainedAdmin: { ...inspection.retainedAdmin, passwordHash: 'private-hash' } });
    const element = await EnvironmentResetPage();
    expect(JSON.stringify(element)).not.toMatch(/synthetic-nonce|postgresql|private-hash/);
    const html = renderToStaticMarkup(element);
    expect(html).toContain('La préparation est désactivée');
    expect(html).toContain('Préparer la remise à zéro');
    expect(html).toMatch(/<button[^>]+disabled/);
    expect(mocks.prepare).not.toHaveBeenCalled(); expect(mocks.cancel).not.toHaveBeenCalled();
  });

  it('renders target refusal safely rather than an actionable destructive form', async () => {
    mocks.inspect.mockRejectedValue(new DomainError('reset_multitenant', 'Cette base contient plusieurs organisations. La remise à zéro est refusée.', 409));
    const html = renderToStaticMarkup(await EnvironmentResetPage());
    expect(html).toContain('plusieurs organisations');
    expect(html).not.toContain('reset-password');
  });
});
