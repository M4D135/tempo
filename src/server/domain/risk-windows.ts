// Fenêtres d'anticipation manager — moteur pur, sans I/O.
//
// Le produit doit permettre au manager d'anticiper et d'être tranquille :
// ces fenêtres signalent les périodes où l'équipe risque d'être en sous-
// effectif — croisement de la concentration des absences, des vacances
// scolaires et de la couverture minimale configurée. Aide au décisionnel
// (recrutement, renforcement, refus motivés) : c'est un ÉCLAIRAGE, jamais
// une décision automatique.

export type RiskSeverity = 'haute' | 'moyenne' | 'faible';

export interface RiskDayInput {
  date: string;
  /** Créneaux réellement travaillés ce jour (0 = férié / hors planning). */
  scheduled: number;
  /** Créneaux absents (pré-validés ou approuvés). */
  away: number;
  /** Couverture minimale requise pour la demi-journée la plus exigeante. */
  minimumRequired: number;
  /** La couverture passe sous le seuil de l'équipe sur au moins une moitié. */
  belowMinimum: boolean;
  /** Jour de vacances scolaires (zone configurée de l'organisation). */
  schoolHoliday: boolean;
}

export interface RiskWindow {
  start: string;
  end: string;
  /** Ratio d'absence maximum observé (0 = aucun). */
  awayRatioMax: number;
  /** Nombre d'absents au pic (demi-journées cumulées / 2, arrondi). */
  awayPeak: number;
  /** Jours où la couverture minimale n'était pas atteinte. */
  belowMinimumDays: number;
  /** Jours de vacances scolaires dans la fenêtre. */
  schoolHolidayDays: number;
  /** Jours réellement travaillés et évalués. */
  scoredDays: number;
  severity: RiskSeverity;
  reasons: string[];
}

export interface RiskWindowConfig {
  /** Ratio d'absence au-delà duquel un jour est « à risque ». Défaut 0,5. */
  awayRatioThreshold: number;
  /** Longueur minimale d'une fenêtre signalable (jours civils). Défaut 3. */
  minWindowDays: number;
  /** Trou de jours calmes toléré à l'intérieur d'une fenêtre. Défaut 2. */
  mergeGapDays: number;
}

const DEFAULT_CONFIG: RiskWindowConfig = {
  awayRatioThreshold: 0.5,
  minWindowDays: 3,
  mergeGapDays: 2,
};

interface ScoredDay {
  /** Jour effectivement travaillé (des créneaux sont planifiés). */
  worked: boolean;
  atRisk: boolean;
  ratio: number;
  belowMinimum: boolean;
  schoolHoliday: boolean;
  away: number;
}

function scoreDay(day: RiskDayInput, config: RiskWindowConfig): ScoredDay {
  const worked = day.scheduled > 0;
  const ratio = worked ? day.away / day.scheduled : 0;
  const belowMinimum = worked && day.belowMinimum;
  return {
    worked,
    atRisk: ratio >= config.awayRatioThreshold || belowMinimum,
    ratio,
    belowMinimum,
    schoolHoliday: day.schoolHoliday,
    away: day.away,
  };
}

function severityOf(window: {
  awayRatioMax: number;
  belowMinimumDays: number;
  schoolHolidayDays: number;
  scoredDays: number;
}): RiskSeverity {
  const schoolBonus = window.scoredDays > 0
    && window.schoolHolidayDays / window.scoredDays >= 0.25;
  if (window.belowMinimumDays >= 1) return 'haute';
  if ((window.awayRatioMax >= 0.6 && schoolBonus) || window.awayRatioMax >= 0.8) return 'haute';
  if (window.awayRatioMax >= 0.6 || (window.awayRatioMax >= 0.5 && schoolBonus)) return 'moyenne';
  return 'faible';
}

function addDaysISO(iso: string, days: number): string {
  const [y, m, d] = iso.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
}

/**
 * Détecte les fenêtres à risque sur une plage de jours consécutifs.
 *
 * Les jours sans créneau travaillé (fériés, week-ends, plages hors planning)
 * sont NEUTRES : transparents pour le détecteur — ils ne déclenchent rien,
 * ne coupent pas les fenêtres et ne comptent pas dans les trous. Deux
 * segments séparés par au plus mergeGapDays jours travaillés calmes sont
 * fusionnés ; les fenêtres plus courtes que minWindowDays (en jours civils)
 * sont ignorées.
 */
export function detectRiskWindows(
  days: readonly RiskDayInput[],
  config: Partial<RiskWindowConfig> = {},
): RiskWindow[] {
  const cfg: RiskWindowConfig = { ...DEFAULT_CONFIG, ...config };
  if (days.length === 0) return [];

  const scored = new Map(days.map((day) => [day.date, scoreDay(day, cfg)]));
  const sortedDates = days.map((day) => day.date).sort();
  const first = sortedDates[0];
  const last = sortedDates[sortedDates.length - 1];
  if (!first || !last) return [];

  // Parcours jour par jour sur la plage civile. Les jours neutres sautent
  // sans effet ; les jours à risque ouvrent/étendent la fenêtre courante ;
  // les jours calmes colmatent les trous tant qu'ils restent sous le seuil.
  const segments: { start: string; end: string }[] = [];
  let current: { start: string; end: string } | null = null;
  let calmStreak = 0;
  let cursor = first;
  while (cursor <= last) {
    const day = scored.get(cursor);
    if (day && day.worked) {
      if (day.atRisk) {
        if (current) {
          current.end = cursor;
        } else {
          current = { start: cursor, end: cursor };
        }
        calmStreak = 0;
      } else {
        // Jour calme : s'il y a trop de calme d'affilée, la fenêtre se ferme.
        if (current) {
          calmStreak += 1;
          if (calmStreak > cfg.mergeGapDays) {
            segments.push(current);
            current = null;
            calmStreak = 0;
          }
        }
      }
    }
    if (cursor === last) break;
    cursor = addDaysISO(cursor, 1);
  }
  if (current) segments.push(current);

  return segments
    .filter((segment) => addDaysISO(segment.end, 1) !== segment.start)
    .map((segment) => {
      const inWindow = days.filter(
        (day) => day.date >= segment.start && day.date <= segment.end,
      );
      const evaluated = inWindow.filter((day) => scored.get(day.date)!.worked);
      const awayRatioMax = Math.max(...evaluated.map((day) => scored.get(day.date)!.ratio), 0);
      const belowMinimumDays = evaluated.filter((day) => scored.get(day.date)!.belowMinimum).length;
      const schoolHolidayDays = evaluated.filter((day) => scored.get(day.date)!.schoolHoliday).length;
      const awayPeak = Math.max(...evaluated.map((day) => scored.get(day.date)!.away), 0);
      const length = addDaysISO(segment.end, 1) === segment.start
        ? 1
        : Math.round((Date.parse(`${segment.end}T00:00:00Z`) - Date.parse(`${segment.start}T00:00:00Z`)) / 86_400_000) + 1;
      const scoredDays = evaluated.length;
      if (length < cfg.minWindowDays) return null;
      const severity = severityOf({
        awayRatioMax,
        belowMinimumDays,
        schoolHolidayDays,
        scoredDays,
      });
      const reasons: string[] = [];
      if (belowMinimumDays >= 1) {
        reasons.push(
          `couverture minimale non atteinte ${belowMinimumDays} jour${belowMinimumDays > 1 ? 's' : ''}`,
        );
      }
      if (awayRatioMax >= 0.6) {
        reasons.push(`pic de ${Math.round(awayRatioMax * 100)} % d’absence`);
      } else if (awayRatioMax >= 0.5) {
        reasons.push(`concentration d’absences atteignant ${Math.round(awayRatioMax * 100)} %`);
      }
      if (schoolHolidayDays >= 1) {
        reasons.push(`chevauche ${schoolHolidayDays} jour${schoolHolidayDays > 1 ? 's' : ''} de vacances scolaires`);
      }
      if (reasons.length === 0) reasons.push('sous-effectif ponctuel');
      return {
        start: segment.start,
        end: segment.end,
        awayRatioMax,
        awayPeak,
        belowMinimumDays,
        schoolHolidayDays,
        scoredDays,
        severity,
        reasons,
      };
    })
    .filter((window): window is RiskWindow => window !== null);
}