'use server';

import { z } from 'zod';
import { requireUser } from '@/server/auth';
import { getEffectivePermissions } from '@/server/acl/engine';
import { scopeForCalendarPermissions } from '@/lib/calendar-scope';
import { isValidISODate, diffDays } from '@/lib/dates';
import { takeRateLimit } from '@/lib/rate-limit';
import { DomainError, forbidden } from '@/server/services/errors';
import { readExcelWorkbook, workbookPreview } from '@/server/services/excel-workbook';
import { compareTeamExcel } from '@/server/services/excel-reconciliation';
import { ExcelReconciliationError } from '@/server/domain/excel-reconciliation';

const column = z.number().int().min(1).max(128);
const mappingSchema = z.object({
  sheet: z.number().int().min(0).max(11), format: z.enum(['list', 'grid', 'sauge']),
  headerRow: z.number().int().min(1).max(2499), personColumn: column, startColumn: column, endColumn: column,
  startPartColumn: z.number().int().min(0).max(128), endPartColumn: z.number().int().min(0).max(128), firstDateColumn: column,
  absenceMarkers: z.string().max(500), absenceColors: z.array(z.string().regex(/^[A-F0-9]{6}$/)).max(128),
  from: z.string().refine(isValidISODate), to: z.string().refine(isValidISODate), includeWeekends: z.boolean(),
}).refine((value) => value.from <= value.to && diffDays(value.from, value.to) <= 366, 'Choisissez une période de 367 jours maximum.');

const EXCEL_MAX_BYTES = 2 * 1024 * 1024;

async function prepare(data: FormData) {
  const actor = await requireUser();
  const permissions = await getEffectivePermissions(actor.id);
  if (!permissions.has('export.all') || scopeForCalendarPermissions(permissions) === 'OWN') throw forbidden('Cette vérification nécessite les droits d’export administratif et de consultation du calendrier d’équipe.');
  if (!takeRateLimit(`excel:${actor.organizationId}:${actor.id}`, 12, 60_000).allowed) throw new DomainError('rate_limited', 'Patientez une minute avant une nouvelle analyse.', 422);
  const file = data.get('file');
  if (!(file instanceof File)) throw new DomainError('excel_file_required', 'Choisissez votre classeur Excel.', 422);
  // Divers (A §13) : taille bornée comme l'import d'utilisateurs, avant toute lecture.
  if (file.size > EXCEL_MAX_BYTES) throw new DomainError('excel_file_too_large', 'Classeur trop volumineux (2 Mo maximum). Retirez les feuilles inutiles puis réessayez.', 422);
  return { actor, sheets: await readExcelWorkbook(file) };
}

export async function inspectExcelAction(data: FormData) {
  try {
    const { sheets } = await prepare(data);
    if (!sheets.length) return { ok: false as const, error: 'Le classeur ne contient aucune feuille visible.' };
    return { ok: true as const, sheets: workbookPreview(sheets) };
  } catch (error) {
    if (error instanceof DomainError) return { ok: false as const, error: error.message };
    throw error;
  }
}

export async function compareExcelAction(data: FormData) {
  try {
    let raw: unknown;
    try { raw = JSON.parse(String(data.get('mapping'))); } catch { raw = null; }
    const parsed = mappingSchema.safeParse(raw);
    if (!parsed.success) return { ok: false as const, error: 'Vérifiez les colonnes et la période (367 jours maximum).' };
    const { actor, sheets } = await prepare(data);
    const sheet = sheets[parsed.data.sheet];
    if (!sheet) return { ok: false as const, error: 'Cette feuille n’existe plus. Sélectionnez le classeur à nouveau.' };
    return { ok: true as const, result: await compareTeamExcel(actor, sheet, parsed.data) };
  } catch (error) {
    if (error instanceof DomainError || error instanceof ExcelReconciliationError) return { ok: false as const, error: error.message };
    throw error;
  }
}
