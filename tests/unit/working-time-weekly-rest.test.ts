import { describe, expect, it } from 'vitest';
import { addDays, eachDay } from '@/lib/dates';
import { civilTimeToInstant } from '@/lib/shift-time';
import { workingTimeIssues, workingTimeRules, type WorkingTimeSettings, type WorkingTimeShift } from '@/server/domain/working-time';

// Décision de David sur le constat R2 (relecture du lot 16) : chaque semaine
// civile (lundi 0 h → dimanche 24 h, fuseau de l'équipe) doit contenir un
// repos continu d'au moins `minWeeklyRestMinutes` (35 h par défaut), dont au
// moins min(24 h, ce repère) dans la semaine elle-même. Un repos qui ne déborde
// que de quelques heures sur la semaine ne suffit plus. La personne reste
// présumée au repos après son dernier service connu (fin d'horizon), jamais
// avant son premier service connu.
const PARIS = 'Europe/Paris';
const hm = (value: string) => { const [hours, minutes] = value.split(':').map(Number); return hours * 60 + minutes; };
const instant = (date: string, time: string) => civilTimeToInstant(date, hm(time), PARIS).getTime() / 60_000;

/** Service en heures de Paris ; une fin antérieure au début finit le lendemain. */
function shift(date: string, from: string, to: string): WorkingTimeShift {
  const start = instant(date, from);
  const end = instant(hm(to) <= hm(from) ? addDays(date, 1) : date, to);
  return { id: `${date}@${from}`, date, start, end, workedMinutes: end - start, breakMinutes: 0 };
}
const days = (from: string, to: string, start: string, end: string) => eachDay(from, to).map((date) => shift(date, start, end));

function weeklyRest(shifts: WorkingTimeShift[], settings: WorkingTimeSettings = {}, focus = shifts) {
  return workingTimeIssues({ shifts, focusIds: new Set(focus.map((item) => item.id)), rulesAt: () => workingTimeRules(settings), timeZoneAt: () => PARIS })
    .filter((issue) => issue.code === 'weekly_rest');
}
const weeks = (issues: readonly { date: string }[]) => issues.map((issue) => issue.date);

describe('décision R2 : repos hebdomadaire dans chaque semaine civile', () => {
  it('cas B : vingt-huit jours d’affilée, chaque semaine complète est signalée, y compris la première et la dernière', () => {
    expect(weeks(weeklyRest(days('2026-11-02', '2026-11-29', '06:00', '13:00')))).toEqual(['2026-11-02', '2026-11-09', '2026-11-16', '2026-11-23']);
  });

  it('une semaine de bureau classique, du lundi au vendredi, ne déclenche aucune alerte', () => {
    const office = eachDay('2026-11-02', '2026-11-22').filter((date) => !['2026-11-07', '2026-11-08', '2026-11-14', '2026-11-15', '2026-11-21', '2026-11-22'].includes(date))
      .map((date) => shift(date, '09:00', '17:00'));
    expect(weeklyRest(office)).toEqual([]);
  });

  it('un repos de 35 h du samedi 13 h au dimanche 24 h suffit ; une minute de moins est signalée', () => {
    const week = (saturdayEnd: string) => [
      ...days('2026-11-02', '2026-11-06', '06:00', '13:00'), shift('2026-11-07', '06:00', saturdayEnd),
      shift('2026-11-09', '00:00', '07:00'), ...days('2026-11-10', '2026-11-14', '06:00', '13:00'), shift('2026-11-16', '00:00', '07:00'),
    ];
    expect(weeklyRest(week('13:00'))).toEqual([]);
    const short = weeklyRest(week('13:01'));
    expect(weeks(short)).toEqual(['2026-11-02']);
    expect(short[0].message).toBe('Aucun repos continu d’au moins 35 h, dont 24 h dans la semaine (plus long repos dans la semaine : 34 h 59).');
  });

  it('un repos de 36 h du dimanche 20 h au mardi 8 h ne compte que pour la semaine où en tombent au moins 24 h', () => {
    const plan = [
      ...days('2026-11-02', '2026-11-07', '06:00', '13:00'), shift('2026-11-08', '12:00', '20:00'),
      ...days('2026-11-10', '2026-11-15', '08:00', '15:00'), shift('2026-11-16', '08:00', '15:00'),
    ];
    const issues = weeklyRest(plan);
    // Seules 4 h de ce repos tombent dans la semaine du dimanche, 32 h dans la suivante.
    expect(weeks(issues)).toEqual(['2026-11-02']);
    expect(issues[0]).toMatchObject({ level: 'warn',
      message: 'Aucun repos continu d’au moins 35 h, dont 24 h dans la semaine (plus long repos dans la semaine : 23 h).' });
  });

  it('un repos de 24 h dans la semaine mais trop court au total donne sa durée continue', () => {
    // Samedi 22 h → lundi 8 h : 34 h, dont 26 h dans la semaine ; la semaine suivante finit samedi.
    const plan = [...days('2026-11-02', '2026-11-06', '06:00', '13:00'), shift('2026-11-07', '14:00', '22:00'), ...days('2026-11-09', '2026-11-14', '08:00', '15:00')];
    const issues = weeklyRest(plan);
    expect(weeks(issues)).toEqual(['2026-11-02']);
    expect(issues[0].message).toBe('Aucun repos continu d’au moins 35 h, dont 24 h dans la semaine (plus long repos dans la semaine : 26 h, au sein d’un repos continu de 34 h).');
  });

  it('un repos qui déborde sur la semaine voisine compte s’il y laisse au moins 24 h', () => {
    // Vendredi 13 h → lundi 6 h : 65 h, dont 59 h dans la semaine du vendredi et 6 h dans la suivante.
    const plan = [...days('2026-11-02', '2026-11-06', '06:00', '13:00'), ...days('2026-11-09', '2026-11-15', '06:00', '13:00'), shift('2026-11-16', '06:00', '13:00')];
    expect(weeks(weeklyRest(plan))).toEqual(['2026-11-09']);
    const message = weeklyRest(plan)[0].message;
    expect(message).toBe('Aucun repos continu d’au moins 35 h, dont 24 h dans la semaine (plus long repos dans la semaine : 17 h).');
  });

  it('présume le repos après le dernier service connu (fin d’horizon)', () => {
    // Samedi 15 h → dimanche 24 h : 33 h dans la semaine, rien de connu ensuite.
    expect(weeklyRest([...days('2026-11-02', '2026-11-06', '06:00', '13:00'), shift('2026-11-07', '06:00', '15:00')])).toEqual([]);
    // Le même repos interrompu lundi à 0 h par un service connu est trop court.
    expect(weeks(weeklyRest([...days('2026-11-02', '2026-11-06', '06:00', '13:00'), shift('2026-11-07', '06:00', '15:00'), shift('2026-11-09', '00:00', '07:00')])))
      .toEqual(['2026-11-02']);
  });

  it('ne présume rien avant le premier service connu : ce repos court depuis la fenêtre de lecture, huit jours avant le service examiné', () => {
    // Remplacement du dimanche 8 novembre : services connus du mardi au samedi,
    // rien entre le samedi 31 octobre 0 h (fenêtre de lecture) et mardi 6 h, soit 78 h.
    const known = days('2026-11-03', '2026-11-07', '06:00', '13:00');
    const sunday = shift('2026-11-08', '06:00', '13:00');
    expect(weeks(weeklyRest([...known, sunday], { minWeeklyRestMinutes: 78 * 60 + 1 }, [sunday]))).toEqual(['2026-11-02']);
    expect(weeklyRest([...known, sunday], { minWeeklyRestMinutes: 78 * 60 }, [sunday])).toEqual([]);
  });

  // Relecture de la décision R2 (fin d'horizon) : la présomption de repos
  // admise à la publication d'une semaine doit être revérifiée quand la
  // période suivante est publiée. La semaine voisine dont un service examiné
  // raccourcit le repos est signalée, et seulement si elle passait sans lui.
  it('revérifie la semaine précédente quand un service examiné raccourcit le repos présumé à sa publication', () => {
    const week1 = [...days('2026-11-02', '2026-11-06', '06:00', '13:00'), shift('2026-11-07', '14:00', '22:00')];
    const week2 = days('2026-11-09', '2026-11-13', '06:00', '13:00');
    // Publiée seule, la semaine du 2 novembre est présumée au repos après samedi 22 h.
    expect(weeklyRest(week1)).toEqual([]);
    // Publication suivante : la reprise du lundi 6 h ramène ce repos à 32 h, dont 26 h dans la semaine du 2 novembre.
    const issues = weeklyRest([...week1, ...week2], {}, week2);
    expect(weeks(issues)).toEqual(['2026-11-02']);
    expect(issues[0].message).toBe('Aucun repos continu d’au moins 35 h, dont 24 h dans la semaine (plus long repos dans la semaine : 26 h, au sein d’un repos continu de 32 h).');
    // Reprise le lundi à 9 h : 35 h de repos, rien à signaler.
    const later = days('2026-11-09', '2026-11-13', '09:00', '16:00');
    expect(weeklyRest([...week1, ...later], {}, later)).toEqual([]);
    // Une semaine voisine déjà insuffisante sans les services examinés n'est pas signalée de nouveau.
    expect(weeklyRest([...days('2026-11-02', '2026-11-08', '06:00', '13:00'), ...week2], {}, week2)).toEqual([]);
    expect(weeklyRest([...week1, ...week2], { minWeeklyRestMinutes: 0 }, week2)).toEqual([]);
  });

  it('revérifie la semaine suivante quand une nuit examinée déborde sur son lundi', () => {
    // Semaine du 9 novembre déjà publiée : repos du lundi, puis mardi → dimanche.
    const next = days('2026-11-10', '2026-11-15', '06:00', '13:00');
    const night = shift('2026-11-08', '22:00', '06:00');
    const examined = [...days('2026-11-02', '2026-11-05', '06:00', '13:00'), night];
    expect(weeklyRest(next)).toEqual([]);
    // La nuit du dimanche finit lundi à 6 h : il ne reste que 24 h de repos avant mardi 6 h.
    const issues = weeklyRest([...examined, ...next], {}, examined);
    expect(weeks(issues)).toEqual(['2026-11-09']);
    expect(issues[0].message).toBe('Aucun repos continu d’au moins 35 h, dont 24 h dans la semaine (plus long repos dans la semaine : 24 h).');
  });

  it('changement d’heure du 28 mars 2027 : instants réels, dimanche de 23 h', () => {
    const before = days('2027-03-22', '2027-03-26', '06:00', '13:00');
    const plan = (saturdayEnd: string, mondayStart: string) => [...before, shift('2027-03-27', '06:00', saturdayEnd), shift('2027-03-29', mondayStart, '18:00')];
    // Samedi 23 h → lundi 11 h : 36 h d'horloge, 35 h réelles, dont 24 h dans la semaine.
    expect(weeklyRest(plan('23:00', '11:00'))).toEqual([]);
    // Lundi 10 h 59 : 35 h 59 d'horloge mais 34 h 59 réelles.
    expect(weeks(weeklyRest(plan('23:00', '10:59')))).toEqual(['2027-03-22']);
    // Samedi 23 h 01 : 23 h 59 seulement dans une semaine raccourcie, même avec 36 h 59 réelles au total.
    const late = weeklyRest(plan('23:01', '13:00'));
    expect(weeks(late)).toEqual(['2027-03-22']);
    expect(late[0].message).toBe('Aucun repos continu d’au moins 35 h, dont 24 h dans la semaine (plus long repos dans la semaine : 23 h 59).');
  });

  it('changement d’heure du 25 octobre 2026 : le dimanche de 25 h compte pour 25 h', () => {
    const plan = (nextMonday: string, from: string) => [...days(from, addDays(from, 4), '06:00', '13:00'), shift(addDays(from, 5), '17:00', '01:00'), shift(addDays(from, 7), nextMonday, '18:00')];
    // Nuit du samedi 17 h → dimanche 1 h, reprise lundi 11 h : 34 h d'horloge, 35 h réelles, dont 24 h dans la semaine.
    expect(weeklyRest(plan('11:00', '2026-10-19'))).toEqual([]);
    expect(weeks(weeklyRest(plan('10:59', '2026-10-19')))).toEqual(['2026-10-19']);
    // La même semaine, sans changement d'heure, n'offre que 34 h, dont 23 h dans la semaine.
    expect(weeks(weeklyRest(plan('11:00', '2026-10-12')))).toEqual(['2026-10-12']);
  });

  it('un réglage à 0 désactive le repère', () => {
    expect(weeklyRest(days('2026-11-02', '2026-11-29', '06:00', '13:00'), { minWeeklyRestMinutes: 0 })).toEqual([]);
  });

  it('un réglage de 1 000 minutes, inférieur à 24 h, doit tomber entièrement dans la semaine', () => {
    expect(weeklyRest(days('2026-11-02', '2026-11-15', '06:00', '13:00'), { minWeeklyRestMinutes: 1000 })).toEqual([]);
    const short = weeklyRest(days('2026-11-02', '2026-11-15', '06:00', '14:00'), { minWeeklyRestMinutes: 1000 });
    expect(weeks(short)).toEqual(['2026-11-02', '2026-11-09']);
    expect(short[0].message).toBe('Aucun repos continu d’au moins 16 h 40 dans la semaine (plus long repos dans la semaine : 16 h).');
    // Dimanche 14 h → lundi 10 h : 20 h, mais 10 h seulement de chaque côté.
    const straddling = [...days('2026-11-02', '2026-11-07', '06:00', '22:00'), shift('2026-11-08', '06:00', '14:00'), shift('2026-11-09', '10:00', '22:00'),
      ...days('2026-11-10', '2026-11-15', '06:00', '22:00')];
    expect(weeks(weeklyRest(straddling, { minWeeklyRestMinutes: 1000 }))).toEqual(['2026-11-02', '2026-11-09']);
  });
});
