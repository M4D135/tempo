import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  checkPermission: vi.fn(),
  siteFindMany: vi.fn(),
  siteFindFirst: vi.fn(),
  siteCreate: vi.fn(),
  siteUpdate: vi.fn(),
  siteDelete: vi.fn(),
  calendarFindFirst: vi.fn(),
  transaction: vi.fn(),
  audit: vi.fn(),
}));

vi.mock('@/server/db', () => ({
  db: {
    site: {
      findMany: mocks.siteFindMany,
      findFirst: mocks.siteFindFirst,
      create: mocks.siteCreate,
      update: mocks.siteUpdate,
      delete: mocks.siteDelete,
    },
    holidayCalendar: { findFirst: mocks.calendarFindFirst },
    $transaction: mocks.transaction,
  },
}));

vi.mock('@/server/acl/engine', () => ({ checkPermission: mocks.checkPermission }));
vi.mock('@/server/services/audit', () => ({ audit: mocks.audit }));

import {
  deleteSite,
  normalizeSiteInput,
  upsertSite,
} from '@/server/services/sites';

const actor = { id: 'admin-a', organizationId: 'org-a' };

describe('sites et agences — validation', () => {
  it('normalise une saisie complète', () => {
    const data = normalizeSiteInput({
      name: '  Agence de Lyon  ',
      address: '12 rue de la République',
      postalCode: '69002',
      city: 'Lyon',
      latitude: 45.764,
      longitude: 4.8357,
      active: true,
    });
    expect(data).toMatchObject({
      name: 'Agence de Lyon',
      postalCode: '69002',
      latitude: 45.764,
      longitude: 4.8357,
      active: true,
    });
  });

  it('rejette nom vide, coordonnées seules ou hors bornes, code postal invalide', () => {
    expect(() => normalizeSiteInput({ name: '', active: true }))
      .toThrowError(/Nom de site requis/);
    expect(() => normalizeSiteInput({ name: 'X', active: true, latitude: 10 }))
      .toThrowError(/ensemble/);
    expect(() => normalizeSiteInput({ name: 'X', active: true, latitude: 91, longitude: 0 }))
      .toThrowError(/Latitude/);
    expect(() => normalizeSiteInput({ name: 'X', active: true, latitude: 0, longitude: 200 }))
      .toThrowError(/Longitude/);
    expect(() => normalizeSiteInput({ name: 'X', postalCode: '@@', active: true }))
      .toThrowError(/Code postal/);
  });
});

describe('sites et agences — droits et cycle de vie', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.audit.mockResolvedValue(undefined);
    mocks.transaction.mockImplementation(
      (callback: (client: unknown) => unknown) => callback({
        site: { findFirst: mocks.siteFindFirst, create: mocks.siteCreate, update: mocks.siteUpdate },
      }),
    );
  });

  it('réserve l’écriture à team.manage', async () => {
    mocks.checkPermission.mockResolvedValue(false);
    await expect(upsertSite(actor, null, { name: 'Siège', active: true }))
      .rejects.toMatchObject({ code: 'forbidden', status: 403 });
    await expect(deleteSite(actor, 'site-a'))
      .rejects.toMatchObject({ code: 'forbidden', status: 403 });
  });

  it('crée un site borné à l’organisation et le journalise', async () => {
    mocks.checkPermission.mockResolvedValue(true);
    mocks.siteCreate.mockResolvedValue({ id: 'site-1', name: 'Siège', active: true });
    await upsertSite(actor, null, { name: 'Siège', city: 'Paris', active: true });
    expect(mocks.siteCreate).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ organizationId: 'org-a', name: 'Siège' }),
    }));
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'site.create' }));
  });

  it('refuse la suppression d’un site qui porte des comptes', async () => {
    mocks.checkPermission.mockResolvedValue(true);
    mocks.siteFindFirst.mockResolvedValue({
      id: 'site-1', name: 'Siège', _count: { users: 7 },
    });
    await expect(deleteSite(actor, 'site-1'))
      .rejects.toMatchObject({ code: 'site_has_users' });
    expect(mocks.siteDelete).not.toHaveBeenCalled();
  });

  it('supprime un site orphelin après vérification du périmètre', async () => {
    mocks.checkPermission.mockResolvedValue(true);
    mocks.siteFindFirst.mockResolvedValue({
      id: 'site-2', name: 'Ancienne agence', _count: { users: 0 },
    });
    await deleteSite(actor, 'site-2');
    expect(mocks.siteDelete).toHaveBeenCalledWith({ where: { id: 'site-2' } });
  });
});
