'use server';

import { createHash } from 'node:crypto';
import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { diffDays, isValidISODate } from '@/lib/dates';
import { takeRateLimit } from '@/lib/rate-limit';
import { requireAllPermissions } from '@/server/acl/engine';
import { DomainError } from '@/server/services/errors';
import { readExcelWorkbook } from '@/server/services/excel-workbook';
import {
  PLANNING_IMPORT_PERMISSIONS,
  applyPlanningImport,
  inspectPlanningWorkbook,
  previewPlanningImport,
  type PlanningImportPreview,
  type PlanningImportResult,
  type PlanningImportSettings,
  type PlanningWorkbookInspection,
} from '@/server/services/planning-import';
import { withSerializable } from '@/server/services/transactions';

// Le lecteur borné refuse au-delà de 5 Mo ; les actions serveur acceptent 6 Mo.
const MAX_FILE_BYTES = 5 * 1024 * 1024;

const id = z.string().min(1).max(64);
const settingsSchema = z.object({
  sheet: z.number().int().min(0).max(11),
  year: z.number().int().min(2000).max(2100).nullable(),
  teamId: id.nullable(),
  from: z.string().refine(isValidISODate),
  to: z.string().refine(isValidISODate),
  absenceColors: z.array(z.string().regex(/^[A-F0-9]{6}$/)).max(128),
  codeTypes: z.record(z.string().min(1).max(64), id.nullable()).refine((value) => Object.keys(value).length <= 500),
  defaultLeaveTypeId: id,
  createMissing: z.boolean(),
  excluded: z.array(z.string().max(300)).max(1000),
}).refine((value) => value.from <= value.to && diffDays(value.from, value.to) <= 366);

export type PlanningInspectActionResult =
  | { ok: true; filename: string; inspection: PlanningWorkbookInspection }
  | { ok: false; error: string };
export type PlanningPreviewActionResult = { ok: true; preview: PlanningImportPreview } | { ok: false; error: string };
export type PlanningApplyActionResult = { ok: true; result: PlanningImportResult } | { ok: false; error: string };

/** Droits complets (l'import crée des comptes et des absences validées) et cadence bornée. */
async function guard() {
  const actor = await requireAllPermissions(PLANNING_IMPORT_PERMISSIONS);
  if (!takeRateLimit(`planning-import:${actor.organizationId}:${actor.id}`, 20, 60_000).allowed) {
    throw new DomainError('rate_limited', 'Patientez une minute avant une nouvelle analyse.', 422);
  }
  return actor;
}

/**
 * Lit le classeur : contrôle de l'archive puis lecture des fonds de cellule,
 * sans exécuter de formule. Les couleurs conditionnelles sont ignorées (et
 * signalées) : seules comptent les couleurs posées à la main.
 */
async function readUpload(data: FormData) {
  const file = data.get('file');
  if (!(file instanceof File) || file.size === 0) throw new DomainError('excel_file_required', 'Choisissez le classeur Excel du planning (.xlsx).', 422);
  if (file.size > MAX_FILE_BYTES) throw new DomainError('excel_file_too_large', 'Classeur trop volumineux (5 Mo maximum). Retirez les feuilles inutiles puis réessayez.', 422);
  const fileHash = createHash('sha256').update(Buffer.from(await file.arrayBuffer())).digest('hex');
  const sheets = await readExcelWorkbook(file, { conditionalFormatting: 'ignore' });
  if (!sheets.length) throw new DomainError('excel_empty', 'Le classeur ne contient aucune feuille visible.', 422);
  return { filename: (file.name || 'planning.xlsx').slice(0, 200), fileHash, sheets };
}

function readSettings(data: FormData): PlanningImportSettings {
  let raw: unknown;
  try { raw = JSON.parse(String(data.get('settings') ?? '')); } catch { raw = null; }
  const parsed = settingsSchema.safeParse(raw);
  if (!parsed.success) throw new DomainError('planning_settings_invalid', 'Vérifiez la feuille, l’année et la période (367 jours maximum), puis relancez l’analyse.', 422);
  return parsed.data;
}

function failure(error: unknown): { ok: false; error: string } {
  if (error instanceof DomainError) return { ok: false, error: error.message };
  throw error;
}

/** Ce que contient le classeur : feuilles, mois, codes, couleurs, et les choix possibles. */
export async function inspectPlanningAction(data: FormData): Promise<PlanningInspectActionResult> {
  try {
    const actor = await guard();
    const year = Number(data.get('year'));
    const { filename, sheets } = await readUpload(data);
    return { ok: true, filename, inspection: await inspectPlanningWorkbook(actor, sheets, Number.isInteger(year) && year >= 2000 && year <= 2100 ? year : null) };
  } catch (error) {
    return failure(error);
  }
}

/** Analyse à blanc avec les choix de l'administration : rien n'est écrit. */
export async function previewPlanningAction(data: FormData): Promise<PlanningPreviewActionResult> {
  try {
    const actor = await guard();
    const settings = readSettings(data);
    const { sheets } = await readUpload(data);
    const sheet = sheets[settings.sheet];
    if (!sheet) return { ok: false, error: 'Cette feuille n’existe plus. Choisissez le classeur à nouveau.' };
    return { ok: true, preview: await previewPlanningImport(actor, sheet, settings) };
  } catch (error) {
    return failure(error);
  }
}

/** Enregistre exactement l'aperçu validé (même empreinte), en une transaction. */
export async function applyPlanningAction(data: FormData): Promise<PlanningApplyActionResult> {
  try {
    const actor = await guard();
    const settings = readSettings(data);
    const fingerprint = String(data.get('fingerprint') ?? '');
    if (!/^[a-f0-9]{64}$/.test(fingerprint)) return { ok: false, error: 'Relancez l’analyse avant d’enregistrer.' };
    const { filename, fileHash, sheets } = await readUpload(data);
    const sheet = sheets[settings.sheet];
    if (!sheet) return { ok: false, error: 'Cette feuille n’existe plus. Choisissez le classeur à nouveau.' };
    const result = await withSerializable(
      (tx) => applyPlanningImport(actor, sheet, settings, { fingerprint, filename, fileHash }, tx),
      // Un mot de passe haché par compte créé : prévoir large pour une équipe entière.
      { timeout: 120_000 },
    );
    if (result.applied) revalidatePath('/', 'layout');
    return { ok: true, result };
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'P2002') {
      return { ok: false, error: 'Un identifiant de connexion vient d’être pris par un autre compte. Relancez l’analyse puis enregistrez.' };
    }
    return failure(error);
  }
}
