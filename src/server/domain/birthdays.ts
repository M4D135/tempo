import { isValidISODate } from '@/lib/dates';

/**
 * Valide une date de naissance civile saisie par un utilisateur.
 * Une chaîne vide signifie que la date doit être effacée.
 */
export function birthDateValidationError(value: string, today: string): string | null {
  if (value === '') return null;
  if (!isValidISODate(value)) return 'Saisissez une date de naissance valide.';
  if (value > today) return 'La date de naissance ne peut pas être dans le futur.';
  return null;
}

/**
 * Renvoie l'occurrence d'un anniversaire pour une année, sans jamais exposer
 * l'année de naissance. Le 29 février est célébré le 28 les années non bissextiles.
 */
export function birthdayDateForYear(birthDate: string, year: number): string {
  if (!isValidISODate(birthDate)) throw new Error('Date de naissance invalide.');
  if (!Number.isInteger(year) || year < 1 || year > 9999) throw new Error('Année invalide.');

  const monthDay = birthDate.slice(5);
  const candidate = `${String(year).padStart(4, '0')}-${monthDay}`;
  if (isValidISODate(candidate)) return candidate;
  if (monthDay === '02-29') return `${String(year).padStart(4, '0')}-02-28`;
  throw new Error('Date anniversaire invalide.');
}

/** Renvoie l'occurrence si elle appartient au mois YYYY-MM demandé. */
export function birthdayDateForMonth(birthDate: string, month: string): string | null {
  if (!/^\d{4}-\d{2}$/.test(month)) throw new Error('Mois invalide.');
  const occurrence = birthdayDateForYear(birthDate, Number(month.slice(0, 4)));
  return occurrence.startsWith(`${month}-`) ? occurrence : null;
}
