// Constat L13 : la durée maximale et le seuil de pré-validation
// supplémentaire regardent le bloc continu, pas la seule demande.
import { describe, expect, it } from 'vitest';
import { contiguousBlockFor, type ContiguousRequest } from '@/server/domain/consecutive';
import { eachDay, isoWeekday } from '@/lib/dates';

// Lundi 2 août 2027 → vendredi 27 août 2027 ; travail du lundi au vendredi.
const worked = new Set(eachDay('2027-07-26', '2027-09-03').filter((date) => isoWeekday(date) <= 5));
const leave = (id: string, startDate: string, endDate: string, chargedQuantity: number, startPart: ContiguousRequest['startPart'] = 'FULL', endPart: ContiguousRequest['endPart'] = 'FULL'): ContiguousRequest =>
  ({ id, startDate, endDate, chargedQuantity, startPart, endPart });

describe('bloc continu d’absences', () => {
  it('additionne deux semaines accolées par un week-end', () => {
    const block = contiguousBlockFor(leave('b', '2027-08-09', '2027-08-13', 5), [leave('a', '2027-08-02', '2027-08-06', 5)], worked);
    expect(block).toMatchObject({ requestIds: ['a', 'b'], startDate: '2027-08-02', endDate: '2027-08-13', chargedQuantity: 10 });
  });

  it('suit une chaîne dans les deux sens', () => {
    const block = contiguousBlockFor(leave('b', '2027-08-09', '2027-08-13', 5), [leave('c', '2027-08-16', '2027-08-17', 2), leave('a', '2027-08-02', '2027-08-06', 5)], worked);
    expect(block.chargedQuantity).toBe(12);
  });

  it('sépare deux absences entre lesquelles un jour est travaillé', () => {
    const block = contiguousBlockFor(leave('b', '2027-08-06', '2027-08-06', 1), [leave('a', '2027-08-02', '2027-08-04', 3)], worked);
    expect(block).toMatchObject({ requestIds: ['b'], chargedQuantity: 1 });
  });

  it('sépare une absence qui finit le matin de la suivante', () => {
    expect(contiguousBlockFor(leave('b', '2027-08-09', '2027-08-09', 1), [leave('a', '2027-08-02', '2027-08-06', 4.5, 'FULL', 'MORNING')], worked).chargedQuantity).toBe(1);
    expect(contiguousBlockFor(leave('b', '2027-08-09', '2027-08-09', 0.5, 'AFTERNOON', 'AFTERNOON'), [leave('a', '2027-08-02', '2027-08-06', 5)], worked).chargedQuantity).toBe(0.5);
  });

  it('accole le matin et l’après-midi d’un même jour', () => {
    const block = contiguousBlockFor(leave('b', '2027-08-06', '2027-08-06', 0.5, 'AFTERNOON', 'AFTERNOON'), [leave('a', '2027-08-02', '2027-08-06', 4.5, 'FULL', 'MORNING')], worked);
    expect(block.chargedQuantity).toBe(5);
  });

  it('enjambe des jours non travaillés d’un temps partiel', () => {
    const partTime = new Set([...worked].filter((date) => isoWeekday(date) <= 3));
    const block = contiguousBlockFor(leave('b', '2027-08-09', '2027-08-11', 3), [leave('a', '2027-08-02', '2027-08-04', 3)], partTime);
    expect(block.chargedQuantity).toBe(6);
  });
});
