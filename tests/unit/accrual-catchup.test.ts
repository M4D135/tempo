import { describe, expect, it } from 'vitest';
import { accrualCatchupMonths } from '@/server/domain/accrual';
import { parseAccrualCatchupOptions } from '../../scripts/accrual-catchup-options';

describe('rattrapage explicite et borné', () => {
  it('énumère les mois civils y compris décembre et janvier', () => {
    expect(accrualCatchupMonths({ fromMonth: '2025-12', toMonth: '2026-02' }, '2026-10')).toEqual(['2025-12', '2026-01', '2026-02']);
    expect(accrualCatchupMonths({ fromMonth: '2025-11', toMonth: '2026-10' }, '2026-10')).toHaveLength(12);
  });
  it.each([
    { fromMonth: '2025-10', toMonth: '2026-10' }, { fromMonth: '2026-02', toMonth: '2026-01' },
    { fromMonth: '2026-10', toMonth: '2026-11' }, { fromMonth: '2026-00', toMonth: '2026-02' },
    { fromMonth: '2026-1', toMonth: '2026-02' }, { fromMonth: '1969-12', toMonth: '1970-01' },
    { fromMonth: '2026-01', toMonth: '2026-01', userId: '' },
  ])('refuse une plage ou sélection invalide : %j', (input) => expect(() => accrualCatchupMonths(input, '2026-10')).toThrow());
  const args = ['--organization', 'org', '--actor', 'admin', '--from', '2026-09'];
  it('le CLI est en lecture seule par défaut et demande une empreinte et un environnement pour appliquer', () => {
    expect(parseAccrualCatchupOptions(args)).toMatchObject({ apply: false, input: { fromMonth: '2026-09', toMonth: '2026-09' } });
    expect(parseAccrualCatchupOptions([...args, '--apply', '--confirm-hash', 'a'.repeat(64), '--confirm-env', 'prod'])).toMatchObject({ apply: true, approval: { confirmed: true, environment: 'prod' } });
  });
  it.each([['--apply'], ['--to'], ['--apply', '--dry-run'], ['--from', '2026-10'], ['--force'], ['--confirm-env', 'prod']].map((extra) => ({ extra })))('refuse des options ambiguës ou une application non confirmée : %j', ({ extra }) => {
    expect(() => parseAccrualCatchupOptions([...args, ...extra])).toThrow();
  });
});
