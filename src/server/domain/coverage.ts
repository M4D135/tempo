import { tempo } from '@/server/tempo';
import type { ScheduleDay } from './duration';

export type AlertLevel = 'info' | 'warn' | 'block';

export interface CoverageAlert {
  level: AlertLevel;
  code: string;
  message: string;
}

export interface MemberAbsence {
  startDate: string;
  endDate: string;
  status: 'PENDING' | 'APPROVED' | 'CANCELLATION_PENDING' | 'SHORTEN_PENDING';
  startPart?: 'FULL' | 'MORNING' | 'AFTERNOON';
  endPart?: 'FULL' | 'MORNING' | 'AFTERNOON';
}

export interface CoverageMember {
  id: string;
  displayName: string;
  schedule: ScheduleDay[];
  /** Dates civiles fériées pour le site du membre. */
  holidays?: string[];
  plannedHalves?: Record<string, Partial<Record<'MORNING' | 'AFTERNOON', boolean>>>;
  absences: MemberAbsence[];
  /** Bornes civiles inclusives du rattachement à l'équipe simulée. */
  activeFrom?: string | null;
  activeUntil?: string | null;
}

export interface CoverageInput {
  startDate: string;
  endDate: string;
  requesterId: string;
  requesterStartPart?: 'FULL' | 'MORNING' | 'AFTERNOON';
  requesterEndPart?: 'FULL' | 'MORNING' | 'AFTERNOON';
  members: CoverageMember[];
  team: {
    name: string;
    minimumAvailable: number;
    /** ABSOLUTE par défaut pour préserver les règles historiques. */
    thresholdType?: 'ABSOLUTE' | 'PERCENT';
    minimumAvailablePercent?: number;
    mode: 'OFF' | 'WARN' | 'BLOCK';
  } | null;
  /** Compétences détenues par le demandeur, avec les détenteurs actifs. */
  skills: Array<{
    name: string;
    minimumAvailable: number;
    mode: 'OFF' | 'WARN' | 'BLOCK';
    holderIds: string[];
    holderValidity?: Record<string, unknown>;
    requesterValidity?: unknown;
  }>;
  sensitivePeriods: Array<{
    title: string;
    startDate: string;
    endDate: string;
    mode: 'OFF' | 'WARN' | 'BLOCK';
  }>;
}

export interface CoverageDay {
  date: string;
  part: 'MORNING' | 'AFTERNOON';
  scheduled: number; // membres censés travailler sur cette demi-journée
  absent: number;    // dont absents (demande simulée incluse)
  available: number;
  absentNames: string[];
}

export interface CoverageResult {
  days: CoverageDay[];
  worst: CoverageDay | null;
  /** Nombre maximal de collègues (hors demandeur) absents en même temps. */
  maxConcurrentAbsences: number;
  alerts: CoverageAlert[];
  blocked: boolean;
}

export function mergeCoverageResults(results: readonly CoverageResult[]): CoverageResult {
  return tempo('mergeCoverageResults', results);
}

export function minimumRequiredForTeamSlot(
  team: NonNullable<CoverageInput['team']>,
  scheduled: number,
): number {
  return tempo('minimumRequiredForTeamSlot', [team, scheduled]);
}

export function simulateCoverage(input: CoverageInput): CoverageResult {
  return tempo('simulateCoverage', input);
}
