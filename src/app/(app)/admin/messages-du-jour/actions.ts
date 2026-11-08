'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { requireAnyPermission, requirePermission } from '@/server/acl/engine';
import {
  broadcastDailyMessage,
  createDailyMessage,
  deleteDailyMessage,
  setDailyMessagesEnabled,
  updateDailyMessage,
  upsertDailyMessageConfig,
  applyDailyMessageConfigToAllTeams,
  saveSharedDailyMessageConfig,
} from '@/server/services/daily-messages';
import { DomainError } from '@/server/services/errors';

export type DailyMessageActionResult =
  | { ok: true; message: string }
  | { ok: false; error: string };

const nullableText = (max: number) => z.preprocess(
  (value) => (
    value === undefined
    || (typeof value === 'string' && value.trim() === '')
      ? null
      : value
  ),
  z.string().trim().max(max).nullable(),
);

const dailyMessageSchema = z.object({
  teamId: nullableText(191),
  text: z.string().trim().min(1, 'Le message est requis.').max(500),
  origin: nullableText(100),
  culture: nullableText(100),
  country: nullableText(100),
  theme: z.string().trim().min(1, 'Le thème est requis.').max(80),
  tone: z.string().trim().min(1, 'Le ton est requis.').max(80),
  active: z.boolean(),
  author: nullableText(120),
  source: nullableText(240),
});

const ledHexColor = z.string().trim().regex(
  /^#([\da-f]{3}|[\da-f]{6})$/i,
  'Couleur invalide (format attendu #rrvvbb).',
);

const dailyMessageConfigSchema = z.object({
  teamId: z.string().trim().min(1, 'Équipe requise.'),
  enabled: z.boolean(),
  label: nullableText(80),
  mode: z.enum(['DAILY_RANDOM', 'MANUAL']),
  filterThemes: z.array(z.string().trim().min(1).max(80)).max(30),
  filterTones: z.array(z.string().trim().min(1).max(80)).max(30),
  filterOrigins: z.array(z.string().trim().min(1).max(80)).max(30),
  filterCultures: z.array(z.string().trim().min(1).max(80)).max(30),
  filterCountries: z.array(z.string().trim().min(1).max(80)).max(30),
  manualMessageId: nullableText(191),
  appearance: z.object({
    bgColor: ledHexColor.nullable(),
    textColor: ledHexColor.nullable(),
    fontFamily: z.enum(['SYSTEM', 'SERIF', 'MONO', 'ROUNDED']),
    fontScale: z.coerce.number().int().min(70, 'Corps minimum : 70 %.').max(160, 'Corps maximum : 160 %.'),
    height: z.enum(['COMPACT', 'NORMAL', 'LARGE']),
  }),
});

export type DailyMessageActionInput = z.input<typeof dailyMessageSchema>;
export type DailyMessageConfigActionInput = z.input<
  typeof dailyMessageConfigSchema
>;

const MANAGEMENT_PERMISSIONS = [
  'daily-message.manage.all',
  'daily-message.manage.team',
] as const;

function failed(error: unknown): DailyMessageActionResult {
  if (error instanceof DomainError) {
    return { ok: false, error: error.message };
  }
  throw error;
}

function revalidateDailyMessages(): void {
  revalidatePath('/accueil');
  revalidatePath('/admin');
  revalidatePath('/admin/messages-du-jour');
}

export async function setDailyMessagesEnabledAction(
  enabled: boolean,
): Promise<DailyMessageActionResult> {
  const actor = await requirePermission('daily-message.manage.all');
  const parsed = z.boolean().safeParse(enabled);
  if (!parsed.success) {
    return { ok: false, error: 'État du module invalide.' };
  }
  try {
    await setDailyMessagesEnabled(actor, parsed.data);
    revalidateDailyMessages();
    return {
      ok: true,
      message: parsed.data
        ? 'Messages du jour activés.'
        : 'Messages du jour désactivés. Le catalogue est conservé.',
    };
  } catch (error) {
    return failed(error);
  }
}

export async function createDailyMessageAction(
  input: DailyMessageActionInput,
): Promise<DailyMessageActionResult> {
  const actor = await requireAnyPermission(MANAGEMENT_PERMISSIONS);
  const parsed = dailyMessageSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      error: parsed.error.issues[0]?.message ?? 'Message invalide.',
    };
  }
  try {
    await createDailyMessage(actor, parsed.data);
    revalidateDailyMessages();
    return { ok: true, message: 'Message ajouté au catalogue.' };
  } catch (error) {
    return failed(error);
  }
}

export async function updateDailyMessageAction(
  messageId: string,
  input: DailyMessageActionInput,
): Promise<DailyMessageActionResult> {
  const actor = await requireAnyPermission(MANAGEMENT_PERMISSIONS);
  const parsed = dailyMessageSchema.safeParse(input);
  if (!messageId || !parsed.success) {
    return {
      ok: false,
      error: parsed.success
        ? 'Message introuvable.'
        : parsed.error.issues[0]?.message ?? 'Message invalide.',
    };
  }
  try {
    await updateDailyMessage(actor, messageId, parsed.data);
    revalidateDailyMessages();
    return { ok: true, message: 'Message mis à jour.' };
  } catch (error) {
    return failed(error);
  }
}

export async function deleteDailyMessageAction(
  messageId: string,
): Promise<DailyMessageActionResult> {
  const actor = await requireAnyPermission(MANAGEMENT_PERMISSIONS);
  if (!messageId) return { ok: false, error: 'Message introuvable.' };
  try {
    await deleteDailyMessage(actor, messageId);
    revalidateDailyMessages();
    return { ok: true, message: 'Message supprimé.' };
  } catch (error) {
    return failed(error);
  }
}

export async function broadcastDailyMessageAction(
  messageId: string,
): Promise<DailyMessageActionResult> {
  const actor = await requireAnyPermission(MANAGEMENT_PERMISSIONS);
  const parsed = z.string().trim().min(1).max(191).safeParse(messageId);
  if (!parsed.success) {
    return { ok: false, error: 'Message introuvable.' };
  }
  try {
    const result = await broadcastDailyMessage(actor, parsed.data);
    revalidateDailyMessages();
    return {
      ok: true,
      message: `Message diffusé à ${result.count} équipe${result.count > 1 ? 's' : ''}.`,
    };
  } catch (error) {
    return failed(error);
  }
}

const dailyMessageSharedConfigSchema = dailyMessageConfigSchema.omit({ teamId: true });

export type DailyMessageSharedActionInput = z.input<typeof dailyMessageSharedConfigSchema>;

export async function saveSharedDailyMessageConfigAction(
  input: DailyMessageSharedActionInput,
): Promise<DailyMessageActionResult> {
  const actor = await requireAnyPermission(MANAGEMENT_PERMISSIONS);
  const parsed = dailyMessageSharedConfigSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues[0]?.message ?? 'Réglages invalides.' };
  }
  try {
    const result = await saveSharedDailyMessageConfig(actor, parsed.data);
    revalidateDailyMessages();
    return {
      ok: true,
      message: `Bandeau partagé enregistré et appliqué à ${result.count} équipe(s) — les réglages propres aux équipes sont remplacés.`,
    };
  } catch (error) {
    return failed(error);
  }
}

export async function applyDailyMessageConfigToAllTeamsAction(
  teamId: string,
): Promise<DailyMessageActionResult> {
  const actor = await requireAnyPermission(MANAGEMENT_PERMISSIONS);
  if (typeof teamId !== 'string' || teamId.length === 0) {
    return { ok: false, error: 'Équipe invalide.' };
  }
  try {
    const result = await applyDailyMessageConfigToAllTeams(actor, teamId);
    revalidateDailyMessages();
    return {
      ok: true,
      message: result.modeApplied
        ? `Bandeau appliqué à ${result.count} équipe(s).`
        : `Apparence, titre et filtres appliqués à ${result.count} équipe(s). Le message choisi étant réservé à l’équipe source, chaque équipe conserve son mode de sélection.`,
    };
  } catch (error) {
    return failed(error);
  }
}

export async function saveDailyMessageConfigAction(
  input: DailyMessageConfigActionInput,
): Promise<DailyMessageActionResult> {
  const actor = await requireAnyPermission(MANAGEMENT_PERMISSIONS);
  const parsed = dailyMessageConfigSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      error: parsed.error.issues[0]?.message ?? 'Réglages invalides.',
    };
  }
  try {
    await upsertDailyMessageConfig(actor, parsed.data);
    revalidateDailyMessages();
    return { ok: true, message: 'Bandeau de l’équipe enregistré.' };
  } catch (error) {
    return failed(error);
  }
}
