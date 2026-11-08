import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const runtime = vi.hoisted(() => ({
  identitySubject: { findUnique: vi.fn() },
  user: { findFirst: vi.fn() },
}));
vi.mock('@/server/db', () => ({ db: runtime }));

import { hashPassword } from '@/server/auth-password';
import { handleIdentityOperation, resetIdentityRateLimits } from '@/server/identity/authority-server';
import type { StoreClient } from '@/server/identity/store';

const tokens = { read: 'runtime-read-token', write: 'runtime-write-token' };
const password = 'Synthetic-runtime-password-2026';
let passwordHash = '';

function request(extra: Record<string, unknown> = {}) {
  return new Request('http://localhost/api/internal/identity/authenticate', {
    method: 'POST',
    headers: { authorization: `Bearer ${tokens.read}`, 'content-type': 'application/json' },
    body: JSON.stringify({ login: 'person@example.test', password, ...extra }),
  });
}

describe('organisation d’origine du magasin applicatif réel par défaut', () => {
  beforeAll(async () => { passwordHash = await hashPassword(password); });
  beforeEach(() => {
    vi.clearAllMocks();
    resetIdentityRateLimits();
    runtime.identitySubject.findUnique.mockResolvedValue({
      id: 'subject-runtime', email: 'person@example.test', status: 'ACTIVE', version: 3, passwordHash,
    });
    runtime.user.findFirst.mockResolvedValue({ organization: { slug: 'host-tenant' } });
  });

  it('sans deps.store, lit le tenant du compte hôte après authentification', async () => {
    const response = await handleIdentityOperation('authenticate', request({ organizationSlug: 'browser-chosen' }), { tokens });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ subjectId: 'subject-runtime', email: 'person@example.test', version: 3, organizationSlug: 'host-tenant' });
    expect(runtime.user.findFirst).toHaveBeenCalledWith({
      where: { identitySubjectId: 'subject-runtime' }, select: { organization: { select: { slug: true } } },
    });
  });

  it('un sujet sans compte hôte conserve une origine absente', async () => {
    runtime.user.findFirst.mockResolvedValue(null);
    const response = await handleIdentityOperation('authenticate', request(), { tokens });
    expect(response.status).toBe(200);
    expect((await response.json()).organizationSlug).toBeNull();
  });

  it('un client injecté reste la source des identifiants et de leur origine', async () => {
    const injected = {
      identitySubject: { findUnique: vi.fn().mockResolvedValue({ id: 'injected-subject', email: 'person@example.test', status: 'ACTIVE', version: 2, passwordHash }) },
      user: { findFirst: vi.fn().mockResolvedValue({ organization: { slug: 'injected-tenant' } }) },
    };
    const response = await handleIdentityOperation('authenticate', request(), { tokens, store: injected as unknown as StoreClient });
    expect(response.status).toBe(200);
    expect((await response.json()).organizationSlug).toBe('injected-tenant');
    expect(runtime.identitySubject.findUnique).not.toHaveBeenCalled();
    expect(runtime.user.findFirst).not.toHaveBeenCalled();
  });

  it('un mot de passe refusé ne divulgue pas le tenant', async () => {
    const response = await handleIdentityOperation('authenticate', request({ password: 'incorrect-password' }), { tokens });
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'invalid_credentials' });
    expect(runtime.user.findFirst).not.toHaveBeenCalled();
  });
});
