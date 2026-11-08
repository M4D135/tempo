import { isValidISODate } from '@/lib/dates';
import { buildInteropCsv } from '@/lib/csv';
import type { DayPart } from './duration';

export const REQUEST_INTERCHANGE_VERSION = 'tempo.requests.v1';
export const CSV_EXPORT_MAX_ROWS = 10_000;
export const REQUEST_INTERCHANGE_COLUMNS = [
  'format_version', 'request_id', 'user_id', 'user_email', 'user_first_name', 'user_last_name',
  'leave_type_code', 'start_date', 'start_part', 'end_date', 'end_part', 'charged_days',
  'status', 'request_version', 'submitted_at_utc', 'updated_at_utc',
] as const;

export type RequestInterchangeRecord = Record<(typeof REQUEST_INTERCHANGE_COLUMNS)[number], string>;
export interface RequestInterchangeInput {
  id: string;
  userId: string;
  userEmail: string;
  userFirstName: string;
  userLastName: string;
  leaveTypeCode: string;
  startDate: string;
  startPart: DayPart;
  endDate: string;
  endPart: DayPart;
  chargedDays: number;
  status: string;
  version: number;
  submittedAtUtc: string;
  updatedAtUtc: string;
}

/** Contrat explicite : les dates civiles restent du texte, les instants sont UTC. */
export function requestInterchangeRecord(input: RequestInterchangeInput): RequestInterchangeRecord {
  if (!isValidISODate(input.startDate) || !isValidISODate(input.endDate)
    || !Number.isFinite(input.chargedDays) || !Number.isSafeInteger(input.version)) {
    throw new Error('Données de demande invalides pour l’échange.');
  }
  return {
    format_version: REQUEST_INTERCHANGE_VERSION,
    request_id: input.id,
    user_id: input.userId,
    user_email: input.userEmail,
    user_first_name: input.userFirstName,
    user_last_name: input.userLastName,
    leave_type_code: input.leaveTypeCode,
    start_date: input.startDate,
    start_part: input.startPart,
    end_date: input.endDate,
    end_part: input.endPart,
    charged_days: String(input.chargedDays),
    status: input.status,
    request_version: String(input.version),
    submitted_at_utc: input.submittedAtUtc,
    updated_at_utc: input.updatedAtUtc,
  };
}

export function buildRequestsInterchangeCsv(inputs: RequestInterchangeInput[]): string {
  return buildInteropCsv([...REQUEST_INTERCHANGE_COLUMNS], inputs.map((input) => {
    const record = requestInterchangeRecord(input);
    return REQUEST_INTERCHANGE_COLUMNS.map((column) => record[column]);
  }));
}

export interface ExportPeriod { from?: string; to?: string }
/** Les demandes sont filtrées par début civil ; l'audit, par jour UTC. */
export function parseExportPeriod(params: URLSearchParams, allowYear = false): ExportPeriod | null {
  const from = params.get('du') || undefined;
  const to = params.get('au') || undefined;
  const year = params.get('annee') || undefined;
  if ((from && !isValidISODate(from)) || (to && !isValidISODate(to))
    || (from && to && from > to)
    || (year && (!allowYear || !/^\d{4}$/.test(year) || Number(year) < 1000))) return null;
  const lower = [from, year && `${year}-01-01`].filter((value): value is string => !!value).sort().at(-1);
  const upper = [to, year && `${year}-12-31`].filter((value): value is string => !!value).sort().at(0);
  if (lower && upper && lower > upper) return null;
  return { from: lower, to: upper };
}
