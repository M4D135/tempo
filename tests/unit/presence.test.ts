import { describe, expect, it } from 'vitest';
import { defaultSchedule } from '@/server/domain/duration';
import {
  classifyCalendarPresenceHalf,
  classifyPresenceHalf,
  isScheduledHalf,
  requestCoversHalf,
  summarizePresenceHalf,
  type PresenceRequest,
} from '@/server/domain/presence';

const monday = '2026-07-20';
const saturday = '2026-07-25';

function request(
  status: string,
  startPart: PresenceRequest['startPart'] = 'FULL',
  endPart: PresenceRequest['endPart'] = startPart,
): PresenceRequest {
  return {
    startDate: monday,
    endDate: monday,
    startPart,
    endPart,
    status,
  };
}

describe('présences du tableau de bord', () => {
  it('applique lundi–vendredi quand aucun rythme individuel n’est configuré', () => {
    expect(isScheduledHalf(null, monday, 'MORNING')).toBe(true);
    expect(isScheduledHalf([], saturday, 'MORNING')).toBe(false);
  });

  it('respecte chaque demi-journée du rythme individuel', () => {
    const afternoonsOnly = defaultSchedule().map((day) => (
      day.weekday === 1 ? { ...day, morningWorking: false } : day
    ));
    expect(isScheduledHalf(afternoonsOnly, monday, 'MORNING')).toBe(false);
    expect(isScheduledHalf(afternoonsOnly, monday, 'AFTERNOON')).toBe(true);
  });

  it('respecte les bornes matin/après-midi d’une demande', () => {
    const morning = request('APPROVED', 'MORNING', 'MORNING');
    expect(requestCoversHalf(morning, monday, 'MORNING')).toBe(true);
    expect(requestCoversHalf(morning, monday, 'AFTERNOON')).toBe(false);
  });

  it.each(['APPROVED', 'CANCELLATION_PENDING', 'SHORTEN_PENDING'])(
    'conserve %s comme absence effective',
    (status) => {
      expect(classifyPresenceHalf({
        schedule: defaultSchedule(),
        requests: [request(status)],
        date: monday,
        half: 'MORNING',
      })).toBe('away');
    },
  );

  it.each(['PENDING', 'CHANGES_REQUESTED'])(
    'signale %s comme tentative sans retirer la présence',
    (status) => {
      expect(classifyPresenceHalf({
        schedule: defaultSchedule(),
        requests: [request(status)],
        date: monday,
        half: 'MORNING',
      })).toBe('tentative');
    },
  );

  it('donne priorité à une absence approuvée sur une demande en attente chevauchante', () => {
    expect(classifyPresenceHalf({
      schedule: defaultSchedule(),
      requests: [request('PENDING'), request('APPROVED')],
      date: monday,
      half: 'AFTERNOON',
    })).toBe('away');
  });

  it('ne classe jamais présent un créneau non travaillé', () => {
    expect(classifyPresenceHalf({
      schedule: defaultSchedule(),
      requests: [request('PENDING')],
      date: saturday,
      half: 'MORNING',
    })).toBe('not_scheduled');
  });

  it('neutralise un férié du site dans le compteur du tableau de bord', () => {
    expect(classifyPresenceHalf({
      schedule: defaultSchedule(),
      requests: [],
      date: monday,
      half: 'MORNING',
      nonWorking: true,
    })).toBe('not_scheduled');
  });

  it('compte AM/PM selon horaires, absences et bornes de rattachement', () => {
    const afternoonsOnly = defaultSchedule().map((day) => (
      day.weekday === 1 ? { ...day, morningWorking: false } : day
    ));
    const members = [
      {
        activeStart: monday,
        activeEnd: monday,
        schedule: defaultSchedule(),
        requests: [request('APPROVED', 'MORNING', 'MORNING')],
      },
      {
        activeStart: monday,
        activeEnd: monday,
        schedule: afternoonsOnly,
        requests: [request('PENDING', 'AFTERNOON', 'AFTERNOON')],
      },
      {
        activeStart: '2026-07-21',
        activeEnd: '2026-07-31',
        schedule: defaultSchedule(),
        requests: [],
      },
    ];

    expect(summarizePresenceHalf({
      members,
      date: monday,
      half: 'MORNING',
    })).toEqual({ scheduled: 1, away: 1, tentative: 0, present: 0 });
    expect(summarizePresenceHalf({
      members,
      date: monday,
      half: 'AFTERNOON',
    })).toEqual({ scheduled: 2, away: 0, tentative: 1, present: 2 });
  });

  it('neutralise les créneaux collectivement non travaillés', () => {
    expect(summarizePresenceHalf({
      members: [{
        activeStart: monday,
        activeEnd: monday,
        schedule: defaultSchedule(),
        requests: [request('APPROVED')],
      }],
      date: monday,
      half: 'MORNING',
      nonWorking: true,
    })).toEqual({ scheduled: 0, away: 0, tentative: 0, present: 0 });
  });

  it('applique les jours fériés propres au calendrier de chaque membre', () => {
    const members = [
      {
        activeStart: monday,
        activeEnd: monday,
        schedule: defaultSchedule(),
        requests: [],
        holidays: new Set([monday]),
      },
      {
        activeStart: monday,
        activeEnd: monday,
        schedule: defaultSchedule(),
        requests: [],
        holidays: new Set<string>(),
      },
    ];

    expect(summarizePresenceHalf({
      members,
      date: monday,
      half: 'MORNING',
    })).toEqual({ scheduled: 1, away: 0, tentative: 0, present: 1 });
  });

  it('classe un férié comme non travaillé même si une absence couvre la date', () => {
    expect(classifyCalendarPresenceHalf({
      activeStart: monday,
      activeEnd: monday,
      schedule: defaultSchedule(),
      requests: [request('APPROVED')],
      date: monday,
      half: 'MORNING',
      nonWorking: true,
    })).toBe('not_scheduled');
  });

  it('distingue une personne hors de sa période de rattachement', () => {
    expect(classifyCalendarPresenceHalf({
      activeStart: '2026-07-21',
      activeEnd: '2026-07-31',
      schedule: defaultSchedule(),
      requests: [],
      date: monday,
      half: 'AFTERNOON',
    })).toBe('outside_membership');
  });
});
