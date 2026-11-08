import { beforeEach, describe, expect, it, vi } from 'vitest';
import { conflict } from '@/server/services/errors';

const mocks = vi.hoisted(() => ({ user: vi.fn(), record: vi.fn(), refresh: vi.fn(), limit: vi.fn() }));
vi.mock('@/server/auth', () => ({ requireUser: mocks.user }));
vi.mock('next/cache', () => ({ revalidatePath: mocks.refresh }));
vi.mock('@/lib/rate-limit', () => ({ takeRateLimit: mocks.limit }));
vi.mock('@/server/services/attendance', () => ({ recordWebAttendance: mocks.record,
  approveAttendanceDay: vi.fn(), getAttendanceDay: vi.fn(), requestAttendanceCorrection: vi.fn(), reviewAttendanceCorrection: vi.fn() }));
import { attendanceAction } from '@/app/(app)/pointage/actions';

const actor = { id: 'owner', organizationId: 'organization' };
const original = { id: 'recorded-event', kind: 'IN', occurredAt: '2026-01-07T08:00:00.000Z', workDate: '2026-01-07', timeZone: 'Europe/Paris', replayed: false };
function form() {
  const form = new FormData();
  for (const [key, value] of Object.entries({ operation: 'clock', teamId: 'team', kind: 'IN', eventId: 'stable-intention', snapshotToken: 'a'.repeat(64), userId: 'ignored-foreign-user' })) form.set(key, value);
  return form;
}

describe('confirmation et reprise de la badgeuse personnelle', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.user.mockResolvedValue(actor);
    mocks.limit.mockReturnValue({ allowed: true });
    mocks.record.mockResolvedValue(original);
  });

  it('transmet l’intention affichée pour le seul acteur connecté et confirme l’horodatage serveur', async () => {
    const result = await attendanceAction({}, form());
    expect(mocks.record).toHaveBeenCalledWith(actor, { teamId: 'team', kind: 'IN', eventId: 'stable-intention', snapshotToken: 'a'.repeat(64) });
    expect(result).toMatchObject({ code: 'attendance_recorded', recorded: { kind: 'IN', occurredAt: original.occurredAt, workDate: original.workDate, timeZone: 'Europe/Paris', replayed: false } });
    expect(result.success).toContain('Entrée enregistrée');
    expect(result.success).toContain('09:00:00');
    expect(mocks.refresh.mock.calls.flat()).toEqual(['/pointage', '/accueil', '/equipe-maintenant']);
  });

  it('une reprise garde la même intention et rend l’heure originale, explicitement déjà enregistrée', async () => {
    const data = form();
    const first = await attendanceAction({}, data);
    mocks.record.mockResolvedValue({ ...original, replayed: true });
    const replay = await attendanceAction(first, data);
    expect(mocks.record.mock.calls[1]).toEqual(mocks.record.mock.calls[0]);
    expect(replay.code).toBe('attendance_replayed');
    expect(replay.recorded).toEqual({ ...first.recorded, replayed: true });
    expect(replay.recorded?.timeZone).toBe('Europe/Paris');
    expect(replay.success).toContain('Entrée déjà enregistrée');
    expect(replay.success).toContain('09:00:00');
  });

  it('un conflit explicite recharge l’état et ne conserve pas une ancienne confirmation', async () => {
    mocks.record.mockRejectedValue(conflict('stale_clock', 'Vérifiez votre état actualisé.'));
    const result = await attendanceAction({ success: 'Ancien succès', recorded: { ...original, kind: 'IN' } }, form());
    expect(result).toEqual({ code: 'stale_clock', error: 'Vérifiez votre état actualisé.' });
    expect(mocks.refresh).toHaveBeenCalledWith('/pointage');
  });

  it('une interruption inconnue reste incertaine pour que le client garde la même tentative', async () => {
    mocks.record.mockRejectedValue(new Error('Transport interrompu après commit possible'));
    await expect(attendanceAction({}, form())).rejects.toThrow('Transport interrompu');
    expect(mocks.refresh).not.toHaveBeenCalled();
  });

  it('le quota refuse l’action avant tout pointage avec un code exploitable', async () => {
    mocks.limit.mockReturnValue({ allowed: false });
    expect(await attendanceAction({}, form())).toMatchObject({ code: 'rate_limited', error: expect.any(String) });
    expect(mocks.record).not.toHaveBeenCalled();
  });
});
