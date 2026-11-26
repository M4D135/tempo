// Génération d'un classeur Excel au format miroir du calendrier source SAUGE :
// un onglet par année, un tableau empilé par mois (12 tableaux), une ligne par
// personne, chaque jour en deux colonnes (matin / après-midi) fusionnées dans
// l'en-tête. Les demi-journées de congé sont colorées avec la couleur
// personnelle de l'utilisateur. Les week-ends reçoivent un fond gris clair.
//
// Ce format sert à l'archivage et à l'échange. L'import du planning
// (Administration, reprise initiale) sait relire ce classeur.

import ExcelJS from 'exceljs';
import { civilDateStartInTimeZone, diffDays, isoWeekday } from '@/lib/dates';

export interface SaugeUser {
  id: string;
  firstName: string;
  lastName: string;
  avatarColor: string | null;
}

export interface SaugeLeave {
  userId: string;
  startDate: string; // ISO YYYY-MM-DD
  endDate: string; // ISO YYYY-MM-DD
  startPart: 'FULL' | 'MORNING' | 'AFTERNOON';
  endPart: 'FULL' | 'MORNING' | 'AFTERNOON';
}

export interface SaugeExportInput {
  year: number;
  users: SaugeUser[];
  leaves: SaugeLeave[];
}

export const FALLBACK_COLOR = '#5B5BD6';
export const WEEKEND_COLOR = '#F0F0F0';

/** Convertit une couleur hexadécimale « #RRGGBB » en ARGB (FFRRGGBB). */
function hexToARGB(hex: string): string {
  return `FF${hex.replace('#', '').toUpperCase()}`;
}

/** Date ISO YYYY-MM-DD à partir d'une année/mois (1-based)/jour. */
function isoDate(year: number, month1: number, day: number): string {
  const m = String(month1).padStart(2, '0');
  const d = String(day).padStart(2, '0');
  return `${year}-${m}-${d}`;
}

function solidFill(argb: string): ExcelJS.Fill {
  return { type: 'pattern', pattern: 'solid', fgColor: { argb } };
}

/** Construit le classeur Excel au format « calendrier SAUGE ». */
export async function buildSaugeWorkbook(input: SaugeExportInput): Promise<ExcelJS.Workbook> {
  const { year, users, leaves } = input;
  const workbook = new ExcelJS.Workbook();
  const ws = workbook.addWorksheet(String(year));

  // Largeurs : A (prénoms) = 18.57, colonnes de données = 4.5.
  ws.getColumn(1).width = 18.57;
  const lastColIdx = 1 + 31 * 2; // A + 31 jours × 2 sous-colonnes
  for (let c = 2; c <= lastColIdx; c++) ws.getColumn(c).width = 4.5;

  // Gele la colonne A (prénoms toujours visibles au défilement horizontal).
  ws.views = [{ state: 'frozen', xSplit: 1, ySplit: 0 }];

  // Titre (ligne 2), fusionné sur toute la largeur utile.
  const title = `Congés scolaires / Service SAUGE — ${year}`;
  ws.mergeCells(2, 2, 2, lastColIdx);
  const titleCell = ws.getCell(2, 2);
  titleCell.value = title;
  titleCell.font = { bold: true, size: 12 };
  titleCell.alignment = { vertical: 'middle', horizontal: 'center' };

  // Indexation des congés par utilisateur.
  const leavesByUser = new Map<string, SaugeLeave[]>();
  for (const leave of leaves) {
    if (!leavesByUser.has(leave.userId)) leavesByUser.set(leave.userId, []);
    leavesByUser.get(leave.userId)!.push(leave);
  }

  // Un tableau par mois, empilé verticalement à partir de la ligne 3.
  let currentRow = 3;
  for (let month = 1; month <= 12; month++) {
    const monthStart = isoDate(year, month, 1);
    const nextMonthStart = month === 12 ? isoDate(year + 1, 1, 1) : isoDate(year, month + 1, 1);
    const daysInMonth = diffDays(monthStart, nextMonthStart);

    // — En-tête du mois —
    const headerRow = ws.getRow(currentRow);
    const cellA = headerRow.getCell(1);
    // Excel stocke une date sans fuseau : préserver le premier jour civil même
    // lorsque le serveur d'export est à Paris ou de l'autre côté de l'Atlantique.
    cellA.value = civilDateStartInTimeZone(monthStart, 'UTC');
    cellA.numFmt = '[$-40C]mmmm\\-yy;@';
    cellA.alignment = { vertical: 'middle', horizontal: 'center' };
    // Bordure supérieure medium sur toute la ligne d'en-tête.
    for (let c = 1; c <= lastColIdx; c++) {
      headerRow.getCell(c).border = { top: { style: 'medium' } };
    }
    // Numérotation des jours (paires de colonnes fusionnées) + week-ends grisés.
    for (let day = 1; day <= daysInMonth; day++) {
      const colMorning = 2 + (day - 1) * 2;
      const colAfternoon = colMorning + 1;
      ws.mergeCells(currentRow, colMorning, currentRow, colAfternoon);
      const merged = ws.getCell(currentRow, colMorning);
      merged.value = day;
      merged.alignment = { vertical: 'middle', horizontal: 'center' };
      if (isoWeekday(isoDate(year, month, day)) >= 6) {
        ws.getCell(currentRow, colMorning).fill = solidFill(hexToARGB(WEEKEND_COLOR));
        ws.getCell(currentRow, colAfternoon).fill = solidFill(hexToARGB(WEEKEND_COLOR));
      }
    }

    // — Une ligne par utilisateur —
    for (const user of users) {
      const rowIdx = ++currentRow;
      const row = ws.getRow(rowIdx);
      row.getCell(1).value = user.firstName;
      row.getCell(1).alignment = { vertical: 'middle', horizontal: 'left' };

      const userColor = hexToARGB(user.avatarColor ?? FALLBACK_COLOR);
      const userLeaves = leavesByUser.get(user.id) ?? [];

      for (let day = 1; day <= daysInMonth; day++) {
        const colMorning = 2 + (day - 1) * 2;
        const colAfternoon = colMorning + 1;
        const dateIso = isoDate(year, month, day);
        const isWeekend = isoWeekday(dateIso) >= 6;

        // Fond week-end sur la ligne de données (lisibilité).
        if (isWeekend) {
          row.getCell(colMorning).fill = solidFill(hexToARGB(WEEKEND_COLOR));
          row.getCell(colAfternoon).fill = solidFill(hexToARGB(WEEKEND_COLOR));
        }

        // Détermine matin/après-midi colorés selon les congés couvrant ce jour.
        let morning = false;
        let afternoon = false;
        for (const leave of userLeaves) {
          if (dateIso < leave.startDate || dateIso > leave.endDate) continue;
          const isStart = dateIso === leave.startDate;
          const isEnd = dateIso === leave.endDate;

          if (isStart && isEnd) {
            // Un seul jour : combine startPart et endPart.
            const sp = leave.startPart;
            const ep = leave.endPart;
            if (sp === 'FULL' || ep === 'FULL') { morning = afternoon = true; }
            else {
              if (sp === 'MORNING' || ep === 'MORNING') morning = true;
              if (sp === 'AFTERNOON' || ep === 'AFTERNOON') afternoon = true;
            }
          } else if (!isStart && !isEnd) {
            // Jour intermédiaire : journée complète.
            morning = afternoon = true;
          } else if (isStart) {
            if (leave.startPart === 'FULL') { morning = afternoon = true; }
            else if (leave.startPart === 'MORNING') morning = true;
            else afternoon = true;
          } else {
            // isEnd
            if (leave.endPart === 'FULL') { morning = afternoon = true; }
            else if (leave.endPart === 'MORNING') morning = true;
            else afternoon = true;
          }
        }

        if (morning) row.getCell(colMorning).fill = solidFill(userColor);
        if (afternoon) row.getCell(colAfternoon).fill = solidFill(userColor);
      }
    }

    // Passe à l'en-tête du mois suivant (ligne suivante).
    currentRow++;
  }

  return workbook;
}
