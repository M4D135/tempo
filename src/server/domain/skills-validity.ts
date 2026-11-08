import { addDays, isValidISODate } from '@/lib/dates';

export type SkillValidityPeriod = { startsOn: string | null; endsOn: string | null };

/** null conserve les qualifications historiques sans limitation. [] signifie
 * aucune période valable. Les bornes civiles sont inclusives. */
export function parseSkillValidity(value: unknown): SkillValidityPeriod[] | null {
  if (value === null || value === undefined) return null;
  if (!Array.isArray(value) || value.length > 50) throw new Error('Renseignez au maximum 50 périodes de validité.');
  const periods = value.map((item): SkillValidityPeriod => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('Période de compétence invalide.');
    const { startsOn, endsOn } = item;
    if (!(startsOn === null || typeof startsOn === 'string' && isValidISODate(startsOn))
      || !(endsOn === null || typeof endsOn === 'string' && isValidISODate(endsOn))
      || startsOn && endsOn && startsOn > endsOn) throw new Error('Vérifiez les dates de début et de fin de validité.');
    return { startsOn, endsOn };
  }).sort((a, b) => (a.startsOn ?? '').localeCompare(b.startsOn ?? ''));
  for (let i = 1; i < periods.length; i++) {
    if (periods[i - 1].endsOn === null || periods[i].startsOn === null || periods[i].startsOn! <= periods[i - 1].endsOn!) {
      throw new Error('Les périodes de validité ne doivent pas se chevaucher.');
    }
  }
  return periods;
}

export function skillValidForPeriod(validity: unknown, start: string, end: string): boolean {
  if (!isValidISODate(start) || !isValidISODate(end) || end < start) return false;
  let periods: SkillValidityPeriod[] | null;
  try { periods = parseSkillValidity(validity); } catch { return false; }
  if (periods === null) return true;
  let next = start;
  for (const period of periods) {
    if (period.endsOn !== null && period.endsOn < next) continue;
    if (period.startsOn !== null && period.startsOn > next) return false;
    if (period.endsOn === null || period.endsOn >= end) return true;
    next = addDays(period.endsOn, 1);
  }
  return false;
}

export const skillValidOn = (validity: unknown, date: string) => skillValidForPeriod(validity, date, date);

export function skillHasPresentOrFutureValidity(validity: unknown, today: string): boolean {
  try { const periods = parseSkillValidity(validity); return periods === null || periods.some((period) => !period.endsOn || period.endsOn >= today); }
  catch { return false; }
}

/** Prochaine interruption, en absorbant un renouvellement immédiatement contigu. */
export function skillRenewalDeadline(validity: unknown, today: string): string | null {
  if (!skillValidOn(validity, today)) return null;
  const periods = parseSkillValidity(validity);
  if (!periods) return null;
  let last: string | null = null;
  for (const period of periods) {
    if (period.endsOn && period.endsOn < today) continue;
    if (last && period.startsOn && period.startsOn > addDays(last, 1)) break;
    if (period.endsOn === null) return null;
    last = period.endsOn;
  }
  return last;
}
