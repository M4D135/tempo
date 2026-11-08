import { describe, it, expect } from 'vitest';
import ExcelJS from 'exceljs';
import {
  buildSaugeWorkbook,
  WEEKEND_COLOR,
  type SaugeUser,
  type SaugeLeave,
} from '@/server/services/export-sauge-xlsx';

function hexToARGB(hex: string): string {
  return `FF${hex.replace('#', '').toUpperCase()}`;
}

function solidArgb(cell: ExcelJS.Cell): string | undefined {
  const fill = cell.fill as ExcelJS.FillPattern | undefined;
  if (fill?.type !== 'pattern' || fill.pattern !== 'solid') return undefined;
  return (fill.fgColor as { argb?: string }).argb;
}

describe('buildSaugeWorkbook', () => {
  const users: SaugeUser[] = [
    { id: 'u1', firstName: 'Alice', lastName: '', avatarColor: '#FF0000' },
    { id: 'u2', firstName: 'Bob', lastName: '', avatarColor: null },
  ];

  const leaves: SaugeLeave[] = [
    // Alice : journée complète le 5 janvier 2026.
    { userId: 'u1', startDate: '2026-01-05', endDate: '2026-01-05', startPart: 'FULL', endPart: 'FULL' },
    // Bob : matin seulement le 10 janvier 2026.
    { userId: 'u2', startDate: '2026-01-10', endDate: '2026-01-10', startPart: 'MORNING', endPart: 'MORNING' },
    // Alice : 15 → 17 janvier, début après-midi, fin matin.
    { userId: 'u1', startDate: '2026-01-15', endDate: '2026-01-17', startPart: 'AFTERNOON', endPart: 'MORNING' },
  ];

  it('génère le titre, l’en-tête mensuel et colore les demi-jours', async () => {
    const wb = await buildSaugeWorkbook({ year: 2026, users, leaves });
    const ws = wb.getWorksheet('2026');
    expect(ws).toBeDefined();

    // Titre en B2, gras.
    const titleCell = ws!.getCell('B2');
    expect(titleCell.value).toBe('Congés scolaires / Service SAUGE — 2026');
    expect(titleCell.font?.bold).toBeTruthy();

    // En-tête janvier en ligne 3 : A3 = date du mois, jour 5 dans sa colonne fusionnée.
    expect(ws!.getRow(3).getCell(1).value).toBeInstanceOf(Date);
    const col5Header = 2 + (5 - 1) * 2;
    expect(ws!.getCell(3, col5Header).value).toBe(5);

    const aliceRow = 4; // premier user
    const bobRow = 5; // second user

    // Alice — 5 janvier : matin + après-midi colorés (rouge).
    const aliceColor = hexToARGB('#FF0000');
    const col5Morning = 2 + (5 - 1) * 2;
    expect(solidArgb(ws!.getCell(aliceRow, col5Morning))).toBe(aliceColor);
    expect(solidArgb(ws!.getCell(aliceRow, col5Morning + 1))).toBe(aliceColor);

    // Bob — 10 janvier (samedi) : matin coloré (congé). Après-midi grisé (week-end).
    const bobColor = hexToARGB('#5B5BD6');
    const weekendArgb = hexToARGB(WEEKEND_COLOR);
    const col10Morning = 2 + (10 - 1) * 2;
    expect(solidArgb(ws!.getCell(bobRow, col10Morning))).toBe(bobColor);
    expect(solidArgb(ws!.getCell(bobRow, col10Morning + 1))).toBe(weekendArgb);

    // Alice — 15 janvier : après-midi seulement (début après-midi).
    const col15Morning = 2 + (15 - 1) * 2;
    expect(solidArgb(ws!.getCell(aliceRow, col15Morning))).toBeUndefined();
    expect(solidArgb(ws!.getCell(aliceRow, col15Morning + 1))).toBe(aliceColor);

    // Alice — 16 janvier : journée complète (jour intermédiaire).
    const col16Morning = 2 + (16 - 1) * 2;
    expect(solidArgb(ws!.getCell(aliceRow, col16Morning))).toBe(aliceColor);
    expect(solidArgb(ws!.getCell(aliceRow, col16Morning + 1))).toBe(aliceColor);

    // Alice — 17 janvier (samedi) : matin coloré (fin matin), après-midi gris (week-end).
    const col17Morning = 2 + (17 - 1) * 2;
    expect(solidArgb(ws!.getCell(aliceRow, col17Morning))).toBe(aliceColor);
    expect(solidArgb(ws!.getCell(aliceRow, col17Morning + 1))).toBe(weekendArgb);
  });

  it('grise les colonnes de week-end', async () => {
    const wb = await buildSaugeWorkbook({ year: 2026, users: [], leaves: [] });
    const ws = wb.getWorksheet('2026')!;
    // 4 janvier 2026 = dimanche → colonnes du jour 4.
    const col4Morning = 2 + (4 - 1) * 2;
    const weekendArgb = hexToARGB('#F0F0F0');
    expect(solidArgb(ws.getCell(3, col4Morning))).toBe(weekendArgb);
    expect(solidArgb(ws.getCell(3, col4Morning + 1))).toBe(weekendArgb);
  });
});
