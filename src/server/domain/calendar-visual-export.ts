// Règles pures de l'export visuel (PDF/PNG) du calendrier : paramètres reçus du
// navigateur, filtres repris de l'écran, horodatage d'état, nom de fichier et
// trace du téléchargement. Aucune I/O : le service et le bouton s'appuient sur
// ces fonctions, testées hors base et hors navigateur.

import { diffDays, isValidISODate } from '@/lib/dates';

export type VisualExportFormat = 'pdf' | 'png';
export type VisualExportLayout = 'detailed' | 'month' | 'period';

export const VISUAL_EXPORT_LAYOUTS: ReadonlyArray<{ id: VisualExportLayout; label: string }> = [
  { id: 'detailed', label: 'Détaillée (14 jours par page)' },
  { id: 'month', label: 'Un mois par page (A4 paysage)' },
  { id: 'period', label: 'Toute la période sur une page (A3 paysage)' },
];

export function isVisualExportLayout(value: unknown): value is VisualExportLayout {
  return value === 'detailed' || value === 'month' || value === 'period';
}

/** Libellé unique du repère NV (demande en attente, à ne pas confondre avec un refus). */
export const VISUAL_EXPORT_PENDING_LABEL = 'NV : en attente de pré-validation';

export interface VisualExportParams {
  start: string;
  end: string;
  /**
   * Équipe affichée : identifiant, « toutes », ou `null` quand l'écran ne cible
   * aucune équipe (toute l'organisation avec un accès global, sinon soi seul).
   */
  teamId: string | null;
  includePending: boolean;
  format: VisualExportFormat;
  /** Recherche par nom reprise de l'écran ('' : aucune). */
  search?: string;
  /** Seulement les personnes ayant une demande en attente sur la période. */
  pendingOnly?: boolean;
}

export type VisualExportScopeKind = 'all' | 'team' | 'self';

export interface VisualExportLeaveType {
  code: string;
  /** Libellé public du type (seuls les types publics sont exportés). */
  label: string;
  /** Couleur #rrggbb du type, ou null si elle est invalide. */
  color: string | null;
}

export interface VisualExportDay {
  date: string;
  morning: string;
  afternoon: string;
}

export interface VisualExportMember {
  id: string;
  name: string;
  groupId: string;
  groupName: string;
  /**
   * Présent uniquement quand le demandeur a le droit de voir le statut
   * (canSeeTemporaryContract) : sinon la clé est absente des données.
   */
  temporaryContract?: boolean;
  days: VisualExportDay[];
}

export interface VisualExportSnapshot {
  meta: {
    scopeLabel: string;
    scopeKind: VisualExportScopeKind;
    dateRange: { start: string; end: string };
    generatedAt: string;
    /** Fuseau de l'organisation, utilisé pour la date d'état. */
    timeZone: string;
    /** « État au 21/10/2026 à 14 h 32 » dans le fuseau de l'organisation. */
    stateLabel: string;
    format: VisualExportFormat;
    includePending: boolean;
    /** Vrai quand au moins une demande en attente figure dans le document. */
    provisional: boolean;
    filters: { search: string; pendingOnly: boolean };
    memberCount: number;
  };
  /** Types publics réellement présents dans les cases, triés par code. */
  leaveTypes: VisualExportLeaveType[];
  groups: {
    id: string;
    name: string;
    members: VisualExportMember[];
  }[];
}

export const MAX_VISUAL_EXPORT_MEMBERS = 500;
export const MAX_VISUAL_EXPORT_SEARCH_LENGTH = 120;

export function validVisualExportPeriod(start: string, end: string): boolean {
  return isValidISODate(start) && isValidISODate(end) && end >= start && diffDays(start, end) < 366;
}

// ── Filtres repris de l'écran ───────────────────────────────────────────────

/** Même normalisation que la recherche du calendrier : 120 caractères, espaces retirés. */
export function normalizeVisualExportSearch(raw: string | null | undefined): string {
  return (raw ?? '').slice(0, MAX_VISUAL_EXPORT_SEARCH_LENGTH).trim();
}

function foldName(value: string): string {
  return value.normalize('NFD').replace(/[̀-ͯ]/g, '').toLocaleLowerCase('fr');
}

/** Recherche insensible aux accents et à la casse, identique à celle de l'écran. */
export function matchesCalendarSearch(name: string, search: string): boolean {
  if (!search) return true;
  return foldName(name).includes(foldName(search));
}

/** Équipe à exporter : celle des filtres transmis par l'écran, sinon l'équipe affichée. */
export function resolveVisualExportTeam(
  teamId: string | null,
  filters?: { team?: string | null } | null,
): string | null {
  if (filters && filters.team !== undefined) return filters.team || null;
  return teamId || null;
}

// ── Paramètres d'URL (bouton → route) ───────────────────────────────────────

export interface VisualExportQueryInput {
  start: string;
  end: string;
  team: string | null;
  includePending: boolean;
  search: string;
  pendingOnly: boolean;
}

/** Construit la requête envoyée par la boîte de dialogue (aucune donnée implicite). */
export function buildVisualExportQuery(input: VisualExportQueryInput): URLSearchParams {
  const params = new URLSearchParams({
    debut: input.start,
    fin: input.end,
    includePending: input.includePending ? '1' : '0',
  });
  if (input.team) params.set('equipe', input.team);
  const search = normalizeVisualExportSearch(input.search);
  if (search) params.set('recherche', search);
  if (input.pendingOnly) params.set('filtre_nv', '1');
  return params;
}

export type VisualExportQueryResult =
  | { ok: true; params: VisualExportParams }
  | { ok: false; code: string; message: string };

/**
 * Lecture stricte des paramètres de la route. Les demandes en attente sont
 * incluses par défaut, comme à l'écran ; seul `includePending=0` les retire.
 */
export function parseVisualExportQuery(search: URLSearchParams): VisualExportQueryResult {
  const start = search.get('debut');
  const end = search.get('fin');
  if (!start || !end) return { ok: false, code: 'missing_params', message: 'Les paramètres debut et fin sont requis.' };
  const format = search.get('format') ?? 'pdf';
  if (format !== 'pdf' && format !== 'png') return { ok: false, code: 'invalid_format', message: 'Le format doit être pdf ou png.' };
  const team = search.get('equipe');
  return {
    ok: true,
    params: {
      start,
      end,
      teamId: team ? team : null,
      includePending: search.get('includePending') !== '0',
      format,
      search: normalizeVisualExportSearch(search.get('recherche')),
      pendingOnly: search.get('filtre_nv') === '1',
    },
  };
}

// ── Date d'état ─────────────────────────────────────────────────────────────

function safeTimeZone(timeZone: string): string {
  try {
    new Intl.DateTimeFormat('fr-FR', { timeZone }).format(0);
    return timeZone;
  } catch {
    return 'Europe/Paris';
  }
}

/** « État au 21/10/2026 à 14 h 32 », dans le fuseau donné (Europe/Paris si invalide). */
export function formatVisualExportState(instant: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('fr-FR', {
    timeZone: safeTimeZone(timeZone),
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(instant);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value ?? '';
  return `État au ${part('day')}/${part('month')}/${part('year')} à ${Number(part('hour'))} h ${part('minute')}`;
}

// ── Cases du snapshot ───────────────────────────────────────────────────────

export function isPendingCell(value: string): boolean {
  return value.startsWith('pending:');
}

/** Code du type public porté par une case (« type:CP » ou « pending:type:CP »), sinon null. */
export function cellLeaveTypeCode(value: string): string | null {
  const token = isPendingCell(value) ? value.slice('pending:'.length) : value;
  return token.startsWith('type:') ? token.slice('type:'.length) : null;
}

export function snapshotHasPending(groups: VisualExportSnapshot['groups']): boolean {
  return groups.some((group) => group.members.some((member) => member.days.some((day) => isPendingCell(day.morning) || isPendingCell(day.afternoon))));
}

// ── Nom de fichier ──────────────────────────────────────────────────────────

function slugify(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '');
}

/**
 * Nom explicite : période et périmètre, sans aucune donnée personnelle (ni la
 * recherche saisie, ni un nom de personne) ; « filtre » signale un sous-ensemble.
 */
export function visualExportFilename(input: {
  scopeKind: VisualExportScopeKind;
  scopeLabel: string;
  start: string;
  end: string;
  format: VisualExportFormat;
  filtered: boolean;
}): string {
  const scope = input.scopeKind === 'all'
    ? 'toutes-les-equipes'
    : input.scopeKind === 'self'
      ? 'mon-calendrier'
      : `equipe-${slugify(input.scopeLabel) || 'sans-nom'}`;
  const period = input.start === input.end ? input.start : `${input.start}_${input.end}`;
  return `tempo-calendrier_${scope}_${period}${input.filtered ? '_filtre' : ''}.${input.format}`;
}

// ── Trace du téléchargement effectif ────────────────────────────────────────

export const MAX_VISUAL_EXPORT_PAGES = 150;

export interface VisualExportDownload {
  params: VisualExportParams;
  layout: VisualExportLayout | null;
  pageCount: number;
  memberCount: number;
}

function boundedInteger(value: unknown, min: number, max: number): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max ? value : null;
}

/** Valide le corps envoyé au téléchargement effectif (le serveur revérifie le périmètre). */
export function parseVisualExportDownload(body: unknown): { ok: true; value: VisualExportDownload } | { ok: false; message: string } {
  if (!body || typeof body !== 'object') return { ok: false, message: 'Requête de téléchargement invalide.' };
  const input = body as Record<string, unknown>;
  const text = (key: string) => (typeof input[key] === 'string' ? input[key] as string : '');
  const query = new URLSearchParams({
    debut: text('debut'),
    fin: text('fin'),
    format: text('format') || 'pdf',
    includePending: input.includePending === false ? '0' : '1',
  });
  if (text('equipe')) query.set('equipe', text('equipe'));
  if (text('recherche')) query.set('recherche', text('recherche'));
  if (input.pendingOnly === true) query.set('filtre_nv', '1');
  const parsed = parseVisualExportQuery(query);
  if (!parsed.ok) return { ok: false, message: parsed.message };
  const layout = parsed.params.format === 'pdf' ? input.layout : null;
  if (parsed.params.format === 'pdf' && !isVisualExportLayout(layout)) return { ok: false, message: 'Mise en page inconnue.' };
  const pageCount = boundedInteger(input.pageCount, 1, parsed.params.format === 'png' ? 1 : MAX_VISUAL_EXPORT_PAGES);
  const memberCount = boundedInteger(input.memberCount, 0, MAX_VISUAL_EXPORT_MEMBERS);
  if (pageCount === null || memberCount === null) return { ok: false, message: 'Nombre de pages ou de personnes invalide.' };
  return {
    ok: true,
    value: { params: parsed.params, layout: isVisualExportLayout(layout) ? layout : null, pageCount, memberCount },
  };
}
