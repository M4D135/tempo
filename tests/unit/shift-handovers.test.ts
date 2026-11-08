import { describe, expect, it } from 'vitest';
import { handoverDateAllowed, parseShiftHandoverContent, validateHandoverDate } from '@/server/domain/shift-handovers';

describe('cahier de relève', () => {
  it('exige un titre et au moins une rubrique, sans publier de texte vide', () => {
    expect(() => parseShiftHandoverContent({ title: 'Service', instructions: '', incidents: '', followUp: '' })).toThrow();
    expect(parseShiftHandoverContent({ title: '  Nuit  ', instructions: '  Surveiller la température. ', incidents: '', followUp: '' })).toEqual({ title: 'Nuit', instructions: 'Surveiller la température.', incidents: '', followUp: '' });
    expect(() => parseShiftHandoverContent({ title: 'Nuit', instructions: 'a'.repeat(8001), incidents: '', followUp: '' })).toThrow();
  });
  it('borne les dates et les périodes de lecture à la journée concernée', () => {
    expect(() => validateHandoverDate('2026-02-30')).toThrow();
    expect(handoverDateAllowed('2026-09-12', [{ startDate: '2026-09-01', endDate: '2026-09-12' }])).toBe(true);
    expect(handoverDateAllowed('2026-09-13', [{ startDate: '2026-09-01', endDate: '2026-09-12' }])).toBe(false);
    expect(handoverDateAllowed('2026-09-13', [])).toBe(false);
    expect(handoverDateAllowed('2026-09-13', null)).toBe(true);
  });
});
