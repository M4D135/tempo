import { describe, expect, it } from 'vitest';
import { buildIcsCalendar, icsEscape } from '@/lib/ics';

function calendar(input: {
  startDate: string;
  endDate: string;
  startPart: 'FULL' | 'MORNING' | 'AFTERNOON';
  endPart: 'FULL' | 'MORNING' | 'AFTERNOON';
}) {
  return buildIcsCalendar([{
    uid: 'leave-1@tempo.test',
    summary: 'Zoé — Congé',
    ...input,
  }], 'Tempo');
}

describe('export iCalendar', () => {
  it('conserve une journée complète comme événement DATE à fin exclusive', () => {
    const ics = calendar({
      startDate: '2026-08-03',
      endDate: '2026-08-03',
      startPart: 'FULL',
      endPart: 'FULL',
    });
    expect(ics).toContain('DTSTART;VALUE=DATE:20260803');
    expect(ics).toContain('DTEND;VALUE=DATE:20260804');
  });

  it('conserve une demi-journée isolée', () => {
    const ics = calendar({
      startDate: '2026-08-03',
      endDate: '2026-08-03',
      startPart: 'AFTERNOON',
      endPart: 'AFTERNOON',
    });
    expect(ics).toContain('DTSTART;TZID=Europe/Paris:20260803T130000');
    expect(ics).toContain('DTEND;TZID=Europe/Paris:20260803T170000');
  });

  it('préserve les deux bords partiels d’une absence multi-jours', () => {
    const ics = calendar({
      startDate: '2026-08-03',
      endDate: '2026-08-05',
      startPart: 'AFTERNOON',
      endPart: 'MORNING',
    });
    expect(ics).toContain('DTSTART;TZID=Europe/Paris:20260803T130000');
    expect(ics).toContain('DTEND;TZID=Europe/Paris:20260805T120000');
    expect(ics).not.toContain('VALUE=DATE');
  });

  it('échappe le texte injecté dans le document', () => {
    expect(icsEscape('A, B; C\\D\nE')).toBe('A\\, B\\; C\\\\D\\nE');
  });
});
