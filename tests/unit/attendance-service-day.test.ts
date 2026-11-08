import { describe, expect, it } from 'vitest';
import { publishedAttendanceServiceDate } from '@/server/domain/attendance-service-day';

const at = (value: string) => Date.parse(value);
const night = { date: '2030-10-26', startsAt: at('2030-10-26T20:00:00Z'), endsAt: at('2030-10-27T05:00:00Z') };

describe('jour d’entrée fourni par un service publié en cours', () => {
  it('conserve le jour de début au-delà de minuit et des deux occurrences de l’heure d’hiver', () => {
    expect(publishedAttendanceServiceDate([night], night.startsAt)).toBe(night.date);
    expect(publishedAttendanceServiceDate([night], at('2030-10-27T00:30:00Z'))).toBe(night.date);
    expect(publishedAttendanceServiceDate([night], at('2030-10-27T01:30:00Z'))).toBe(night.date);
  });
  it('n’invente aucune marge avant le début, après la fin ou entre deux services', () => {
    expect(publishedAttendanceServiceDate([night], night.startsAt - 1)).toBeNull();
    expect(publishedAttendanceServiceDate([night], night.endsAt)).toBeNull();
    expect(publishedAttendanceServiceDate([], night.startsAt)).toBeNull();
  });
  it('ne choisit pas arbitrairement un service si des sources se chevauchent', () => {
    expect(publishedAttendanceServiceDate([night, { ...night, date: '2030-10-27' }], night.startsAt)).toBeNull();
  });
});
