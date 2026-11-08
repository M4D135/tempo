import { describe, expect, it } from 'vitest';
import { parseSkillValidity, skillRenewalDeadline, skillValidForPeriod, skillValidOn } from '@/server/domain/skills-validity';

describe('compétences datées', () => {
  const periods = [{ startsOn: '2026-01-01', endsOn: '2026-09-30' }, { startsOn: '2026-10-02', endsOn: '2027-01-01' }];
  it('préserve les qualifications historiques et traite les bornes inclusivement', () => {
    expect(skillValidOn(null, '2030-05-01')).toBe(true);
    expect(skillValidOn(undefined, '2030-05-01')).toBe(true);
    expect(skillValidOn(periods, '2026-09-30')).toBe(true);
    expect(skillValidOn(periods, '2026-10-01')).toBe(false);
    expect(skillValidOn(periods, '2026-10-02')).toBe(true);
    expect(skillValidOn([], '2026-09-01')).toBe(false);
  });
  it('refuse une nuit ou une période traversant une interruption', () => {
    expect(skillValidForPeriod(periods, '2026-09-30', '2026-10-02')).toBe(false);
    expect(skillValidForPeriod([{ startsOn: null, endsOn: '2026-09-30' }, { startsOn: '2026-10-01', endsOn: null }], '2026-09-30', '2026-10-02')).toBe(true);
  });
  it('refuse les dates et configurations corrompues sans qualifier par défaut', () => {
    expect(skillValidOn({}, '2026-09-01')).toBe(false);
    expect(skillValidOn(null, '2026-02-30')).toBe(false);
    expect(() => parseSkillValidity([{ startsOn: '2026-10-01', endsOn: '2026-09-01' }])).toThrow();
    expect(() => parseSkillValidity([{ startsOn: null, endsOn: null }, ...periods])).toThrow();
  });
  it('annonce la prochaine interruption et absorbe les renouvellements contigus', () => {
    expect(skillRenewalDeadline(periods, '2026-09-01')).toBe('2026-09-30');
    expect(skillRenewalDeadline([{ startsOn: null, endsOn: '2026-09-30' }, { startsOn: '2026-10-01', endsOn: null }], '2026-09-01')).toBeNull();
  });
});
