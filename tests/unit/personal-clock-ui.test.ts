import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CurrentAttendanceClock } from '@/server/services/attendance';
import type { AttendanceFormState } from '@/app/(app)/pointage/actions';
import { PersonalClock } from '@/app/(app)/pointage/personal-clock';
import { AttendanceTimeline, attendanceDuration } from '@/app/(app)/pointage/attendance-display';
import { createClockSubmission } from '@/app/(app)/pointage/clock-submission';
import AttendancePage from '@/app/(app)/pointage/page';

const mocks = vi.hoisted(() => ({ workspace: vi.fn(), current: vi.fn(), actor: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock('@/server/auth', () => ({ requirePageUser: mocks.actor }));
vi.mock('@/server/services/attendance', () => ({ attendanceWorkspace: mocks.workspace, getCurrentAttendanceClock: mocks.current }));
vi.mock('@/app/(app)/pointage/actions', () => ({ attendanceAction: async () => ({}) }));
// Constat R3 : la page lit les textes publics de l'organisation (aucun ici).
vi.mock('@/server/services/legal-texts', () => ({ getLegalTextLinksForOrganization: async () => [] }));

const clock: CurrentAttendanceClock = {
  teamId: 'team-a', teamName: 'Atelier A', workDate: '2026-09-08', timeZone: 'Europe/Paris', serverNow: '2026-09-08T10:05:00.000Z',
  state: 'OUTSIDE', snapshotToken: 'snapshot-synthetic', allowedKinds: ['IN'], lastPoint: null,
  workedMilliseconds: 0, breakMilliseconds: 0, expected: { expectedMinutes: null, plannedStartAt: null, plannedEndAt: null },
  disabledReason: null, openInOtherTeam: null, staleSession: null,
};
function renderClock(override: Partial<CurrentAttendanceClock> = {}, viewedDate = clock.workDate) {
  return renderToStaticMarkup(createElement(PersonalClock, { clock: { ...clock, ...override }, initialEventId: 'event-synthetic', action: async () => ({}), viewedDate }));
}

function buttonKinds(html: string) {
  return [...html.matchAll(/<button\b[^>]*>/g)].map((match) => match[0]).filter((tag) => tag.includes('name="kind"')).map((tag) => /value="([^"]+)"/.exec(tag)?.[1]);
}

describe('Badgeuse personnelle', () => {
  it('présente une seule saisie courante, sans date historique à soumettre', () => {
    const html = renderClock({}, '2026-09-01');
    expect(html).toContain('Hors service');
    expect(html).toContain('La journée consultée plus bas est le 01/09/2026');
    expect(html).toContain('enregistrent l’heure actuelle');
    expect(html).toContain('value="snapshot-synthetic"');
    expect(html).toContain('value="event-synthetic"');
    expect(buttonKinds(html)).toContain('IN');
    expect(buttonKinds(html)).not.toContain('OUT');
    expect(html).not.toContain('name="workDate"');
    expect(html.match(/<form /g)).toHaveLength(1);
    expect(html).toContain('Non publiée');
  });

  it('rend pause et sortie en service avec durée provisoire et dernière action réelle', () => {
    const html = renderClock({ state: 'WORKING', allowedKinds: ['BREAK_START', 'OUT'], workedMilliseconds: 3_900_000, lastPoint: { kind: 'IN', at: '2026-09-08T09:00:00.000Z' } });
    expect(html).toContain('En service');
    expect(html).toContain('Provisoire · service ouvert');
    expect(html).toContain('1 h 05 min');
    expect(html).toContain('Dernière action');
    expect(html).toContain('08/09/2026 11:00:00');
    expect(buttonKinds(html)).toContain('BREAK_START');
    expect(buttonKinds(html)).toContain('OUT');
    expect(buttonKinds(html)).not.toContain('IN');
  });

  it('rend reprise et sortie en pause sans nouvelle entrée possible', () => {
    const html = renderClock({ state: 'BREAK', allowedKinds: ['BREAK_END', 'OUT'], breakMilliseconds: 600_000 });
    expect(html).toContain('En pause');
    expect(html).toContain('Provisoire · pause en cours');
    expect(html).toContain('0 h 10 min');
    expect(buttonKinds(html)).toContain('BREAK_END');
    expect(buttonKinds(html)).not.toContain('IN');
  });

  it('retire les actions désactivées et permet de rejoindre une session dans une autre équipe', () => {
    const html = renderClock({ allowedKinds: [], disabledReason: 'Terminez le service ouvert.', openInOtherTeam: { id: 'team-b', name: 'Atelier B', workDate: '2026-09-07' } });
    expect(html).not.toContain('name="kind"');
    expect(html).toContain('Reprendre le service dans Atelier B');
    expect(html).toContain('teamId=team-b&amp;date=2026-09-07');
  });

  it('conserve les dates réelles des événements de nuit et échappe les noms', () => {
    const html = renderToStaticMarkup(createElement(AttendanceTimeline, { timeZone: 'Europe/Paris', points: [
      { kind: 'IN', at: Date.parse('2026-09-08T20:00:00Z') },
      { kind: 'OUT', at: Date.parse('2026-09-09T04:00:00Z') },
    ] }));
    expect(html).toContain('08/09/2026 22:00:00');
    expect(html).toContain('09/09/2026 06:00:00');
    expect(renderClock({ teamName: '<script>synthetic</script>' })).toContain('&lt;script&gt;synthetic&lt;/script&gt;');
    expect(attendanceDuration(59.9999)).toBe('0 h 59 min');
    expect(attendanceDuration(60)).toBe('1 h 00 min');
  });
});

function data(kind: string, eventId: string, snapshotToken: string) {
  const form = new FormData();
  for (const [key, value] of Object.entries({ kind, eventId, snapshotToken, teamId: 'team-a', operation: 'clock' })) form.set(key, value);
  return form;
}

describe('confirmation réseau du pointage', () => {
  it('réessaie la même action et son même token après une réponse perdue, puis accepte la confirmation de rejeu', async () => {
    const submission = createClockSubmission();
    const sent: FormData[] = [];
    const action = vi.fn(async (_previous: AttendanceFormState, form: FormData): Promise<AttendanceFormState> => {
      sent.push(form);
      if (sent.length === 1) throw new Error('connexion interrompue après écriture serveur');
      return { recorded: { kind: 'IN', occurredAt: clock.serverNow, workDate: clock.workDate, timeZone: clock.timeZone, replayed: true } };
    });
    const first = data('IN', 'attempt-one', 'old-token');
    const failed = await submission.submit(action, {}, first);
    expect(failed.uncertain).toBe(true);
    expect(failed.renewEventId).toBe(false);
    expect(failed.state.recorded).toBeUndefined();
    const result = await submission.submit(action, {}, data('OUT', 'new-id', 'refreshed-token'));
    expect(sent[1]).toBe(first);
    expect(sent[1].get('kind')).toBe('IN');
    expect(sent[1].get('snapshotToken')).toBe('old-token');
    expect(result).toMatchObject({ uncertain: false, renewEventId: true, state: { recorded: { replayed: true } } });
    const next = data('OUT', 'next-id', 'next-token');
    await submission.submit(action, {}, next);
    expect(sent[2]).toBe(next);
  });

  it('abandonne une tentative rejetée explicitement pour état périmé avant un nouveau choix', async () => {
    const submission = createClockSubmission();
    const stale = await submission.submit(async () => ({ code: 'stale_clock', error: 'Votre état a changé.' }), {}, data('IN', 'stale', 'old'));
    expect(stale).toMatchObject({ uncertain: false, renewEventId: true });
    const next = data('BREAK_END', 'next', 'fresh');
    const action = vi.fn(async (): Promise<AttendanceFormState> => ({ error: 'Pointage désactivé.', code: 'clock_disabled' }));
    const result = await submission.submit(action, {}, next);
    expect(action).toHaveBeenCalledWith({}, next);
    expect(result).toMatchObject({ uncertain: false, renewEventId: false });
  });
});

describe('journée personnelle et bilan collectif', () => {
  const team = { id: 'team-a', name: 'Atelier A' };
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.actor.mockResolvedValue({ id: 'owner', timezone: 'Europe/Paris' });
    mocks.current.mockResolvedValue(clock);
    mocks.workspace.mockResolvedValue({ teams: [team], managed: [team], teamId: team.id, date: '2026-09-01', userId: 'owner', day: null, people: [], overview: [] });
  });
  it('ne charge pas le bilan collectif pour la Badgeuse personnelle', async () => {
    const html = renderToStaticMarkup(await AttendancePage({ searchParams: Promise.resolve({ teamId: team.id, date: '2026-09-01' }) }));
    expect(mocks.workspace).toHaveBeenCalledWith(expect.anything(), team.id, '2026-09-01', undefined, { includeOverview: false });
    expect(mocks.current).toHaveBeenCalledWith(expect.objectContaining({ id: 'owner' }), team.id);
    expect(html).toContain('aria-label="Ma badgeuse"');
    expect(html).toContain('vue=equipe');
    expect(html).toContain('/equipe-maintenant?teamId=team-a');
  });
  it('charge la synthèse historique à la demande et conserve le lien vers la journée de chaque personne', async () => {
    mocks.workspace.mockResolvedValue({ teams: [team], managed: [team], teamId: team.id, date: '2026-09-01', userId: 'owner', day: null, people: [], overview: [{ userId: 'member', name: 'Membre synthétique', expectedMinutes: 420, actualMinutes: 415, pendingCorrections: 1, approved: false, status: 'SHORT' }] });
    const html = renderToStaticMarkup(await AttendancePage({ searchParams: Promise.resolve({ teamId: team.id, date: '2026-09-01', vue: 'equipe' }) }));
    expect(mocks.workspace).toHaveBeenCalledWith(expect.anything(), team.id, '2026-09-01', undefined, { includeOverview: true });
    expect(mocks.current).not.toHaveBeenCalled();
    expect(html).toContain('Membre synthétique');
    expect(html).toContain('Correction en attente');
    expect(html).toContain('date=2026-09-01&amp;userId=member#journee');
    expect(html).not.toContain('aria-label="Ma badgeuse"');
  });
  it('n’affiche pas de bouton de pointage dans la consultation d’une autre personne', async () => {
    mocks.workspace.mockResolvedValue({ teams: [team], managed: [team], teamId: team.id, date: '2026-09-01', userId: 'member', day: null, people: [{ id: 'member', firstName: 'Membre', lastName: 'Synthétique' }], overview: [] });
    const html = renderToStaticMarkup(await AttendancePage({ searchParams: Promise.resolve({ teamId: team.id, userId: 'member' }) }));
    expect(mocks.current).not.toHaveBeenCalled();
    expect(html).toContain('Vous consultez le pointage de');
    expect(html).not.toContain('aria-label="Ma badgeuse"');
  });
});
