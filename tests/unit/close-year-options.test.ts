import { describe, expect, it } from 'vitest';
import { parseCloseYearOptions } from '../../scripts/close-year-options';

describe('options de close-year.ts', () => {
  it('sans argument : balayage des échéances du jour, écriture réelle', () => {
    expect(parseCloseYearOptions([])).toEqual({ year: null, orgId: null, dryRun: false });
  });

  it('lit l’année en argument positionnel, dans n’importe quel ordre', () => {
    expect(parseCloseYearOptions(['2026'])).toEqual({ year: 2026, orgId: null, dryRun: false });
    expect(parseCloseYearOptions(['--dry-run', '2026', '--org', 'org-a'])).toEqual({ year: 2026, orgId: 'org-a', dryRun: true });
    expect(parseCloseYearOptions(['--org', 'org-a', '--dry-run'])).toEqual({ year: null, orgId: 'org-a', dryRun: true });
  });

  it('un identifiant d’organisation à quatre chiffres n’est pas pris pour une année', () => {
    expect(parseCloseYearOptions(['--org', '2026'])).toEqual({ year: null, orgId: '2026', dryRun: false });
  });

  it.each([
    [['--year', '2026']],
    [['--year=2026']],
    [['1999']],
    [['2101']],
    [['26']],
    [['2026', '2027']],
    [['--dry-run', '--dry-run']],
    [['--org']],
    [['--org', '--dry-run']],
    [['--org', 'org-a', '--org', 'org-b']],
    [['--force']],
    [['']],
  ])('refuse %j avec le rappel d’usage, sans rien deviner', (argv) => {
    expect(() => parseCloseYearOptions(argv)).toThrow(/Usage : close-year\.ts/);
  });
});
