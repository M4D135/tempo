import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  requireUser: vi.fn(),
  loadAccess: vi.fn(),
  updateUser: vi.fn(),
  setCookie: vi.fn(),
  deleteCookie: vi.fn(),
}));

vi.mock('next/headers', () => ({
  cookies: vi.fn(async () => ({
    set: mocks.setCookie,
    delete: mocks.deleteCookie,
  })),
}));

vi.mock('@/server/auth', () => ({
  requireUser: mocks.requireUser,
}));

vi.mock('@/server/db', () => ({
  db: {
    user: {
      update: mocks.updateUser,
    },
  },
}));

vi.mock('@/server/services/calendar-page-access', () => ({
  loadCalendarTeamAccess: mocks.loadAccess,
}));

import { savePreference as setPrefAction } from '@/server/preferences';

const baseUser = {
  id: 'user-1',
  timezone: 'Europe/Paris',
  calendarTeamId: null,
  primaryTeamId: 'plateforme',
};

describe('préférence d’équipe du calendrier', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireUser.mockResolvedValue(baseUser);
    mocks.updateUser.mockResolvedValue({});
  });

  it('mémorise aussi la vue annuelle dans le profil et le cookie', async () => {
    const result = await setPrefAction('cal:vue', 'annee');

    expect(result).toEqual({ ok: true });
    expect(mocks.updateUser).toHaveBeenCalledWith({
      where: { id: 'user-1' },
      data: { calendarView: 'chaleur-annee' },
    });
    expect(mocks.setCookie).toHaveBeenCalledWith(
      'tempo:pref:cal:vue',
      'chaleur-annee',
      expect.anything(),
    );
  });

  it('accepte le budget réel de trois raccourcis sans rejet silencieux', async () => {
    const serialized = Array.from({ length: 3 }, (_, index) => (
      `${String(index).repeat(30)}|/${index}${'a'.repeat(118)}`
    )).join(';;');

    expect(serialized.length).toBeGreaterThan(400);
    expect(await setPrefAction('nav:liens', serialized)).toEqual({ ok: true });
    expect(mocks.setCookie).toHaveBeenCalledWith(
      'tempo:pref:nav:liens',
      serialized,
      expect.anything(),
    );
  });

  it('normalise « toutes » vers une équipe autorisée avec calendar.view.team', async () => {
    mocks.loadAccess.mockResolvedValue({
      access: 'TEAM',
      teams: [
        { id: 'plateforme', name: 'Plateforme', color: '#123', minimumAvailable: 1 },
      ],
    });

    await setPrefAction('cal:equipe', 'toutes', '2026-08');

    expect(mocks.updateUser).toHaveBeenCalledWith({
      where: { id: 'user-1' },
      data: { calendarTeamId: 'plateforme' },
    });
    expect(mocks.setCookie).toHaveBeenCalledWith(
      'tempo:pref:cal:equipe',
      'plateforme',
      expect.objectContaining({ httpOnly: true, sameSite: 'lax' }),
    );
  });

  it('neutralise un id hors scope au lieu de le persister', async () => {
    mocks.loadAccess.mockResolvedValue({
      access: 'TEAM',
      teams: [
        { id: 'plateforme', name: 'Plateforme', color: '#123', minimumAvailable: 1 },
      ],
    });

    await setPrefAction('cal:equipe', 'support', '2026-08');

    expect(mocks.updateUser).toHaveBeenCalledWith({
      where: { id: 'user-1' },
      data: { calendarTeamId: 'plateforme' },
    });
    expect(mocks.setCookie).not.toHaveBeenCalledWith(
      'tempo:pref:cal:equipe',
      'support',
      expect.anything(),
    );
  });

  it('conserve « toutes » uniquement avec calendar.view.all', async () => {
    mocks.loadAccess.mockResolvedValue({
      access: 'ALL',
      teams: [
        { id: 'plateforme', name: 'Plateforme', color: '#123', minimumAvailable: 1 },
      ],
    });

    await setPrefAction('cal:equipe', 'toutes', '2026-08');

    expect(mocks.updateUser).toHaveBeenCalledWith({
      where: { id: 'user-1' },
      data: { calendarTeamId: null },
    });
    expect(mocks.setCookie).toHaveBeenCalledWith(
      'tempo:pref:cal:equipe',
      'toutes',
      expect.anything(),
    );
  });

  it('n’écrit rien sans permission calendrier', async () => {
    mocks.loadAccess.mockResolvedValue({ access: 'NONE', teams: [] });

    await setPrefAction('cal:equipe', 'plateforme', '2026-08');

    expect(mocks.updateUser).not.toHaveBeenCalled();
    expect(mocks.setCookie).not.toHaveBeenCalled();
    expect(mocks.deleteCookie).not.toHaveBeenCalled();
  });

  it('valide une préférence semaine avec ses bornes inter-mois réelles', async () => {
    mocks.loadAccess.mockResolvedValue({
      access: 'TEAM',
      teams: [
        { id: 'cyber', name: 'Cyber', color: '#456', minimumAvailable: 1 },
      ],
    });

    await setPrefAction(
      'cal:equipe',
      'cyber',
      '2026-08',
      '2026-08-31',
      '2026-09-06',
    );

    expect(mocks.loadAccess).toHaveBeenCalledWith(
      baseUser,
      { start: '2026-08-31', end: '2026-09-06' },
    );
    expect(mocks.updateUser).toHaveBeenCalledWith({
      where: { id: 'user-1' },
      data: { calendarTeamId: 'cyber' },
    });
  });
});
