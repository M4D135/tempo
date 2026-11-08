// Forme « Carte de chaleur » : la vue Année historique, généralisée à toute
// période. Un bloc par mois de la fenêtre (une semaine donne un bloc
// partiel), modes équipe/personne, fenêtres à risque, fériés et vacances
// scolaires. Aucune donnée n'est rechargée : la page fournit déjà
// l'instantané borné par l'organisation, l'accès et la période.

import { calendarPeriodLabel } from '@/server/domain/calendar-display';
import { periodHeatmapLayout } from '@/server/domain/calendar-year';
import { dayCode } from '@/server/domain/calendar-cells';
import { detectRiskWindows } from '@/server/domain/risk-windows';
import { monthName } from '@/server/domain/calendar-year';
import { CalendarYearHeatmap, type YearMemberRow, type YearTeamDay } from './year-heatmap';
import type { CalendarData } from './calendar-data';

export function CalendarHeatmapView({
  data,
  initialMode,
  initialDensity,
  dayHrefBase,
}: {
  data: CalendarData;
  initialMode: 'equipe' | 'membres';
  initialDensity: 'confort' | 'compacte';
  dayHrefBase: string;
}) {
  const groupNameById = new Map<string, string>();
  for (const group of data.groups) {
    const label = group.name ?? (data.team?.name ?? 'Membres');
    for (const row of group.rows) groupNameById.set(row.member.id, label);
  }

  const memberRows: YearMemberRow[] = data.memberRows.map((row) => {
    const member = row.member;
    const states = data.window.days.map((date) => {
      const morning = data.cell(row, date, 'MORNING');
      const afternoon = data.cell(row, date, 'AFTERNOON');
      return dayCode(morning.state, afternoon.state, !!morning.holiday || !!afternoon.holiday);
    }).join('');
    const holidays: [string, string][] = data.window.days.flatMap((date) => {
      const holiday = data.memberHoliday(member.id, date);
      return holiday ? [[date, holiday] as [string, string]] : [];
    });
    return {
      id: member.id,
      name: member.name,
      emoji: member.avatarEmoji,
      color: member.avatarColor,
      imageUrl: member.imageUrl,
      zoom: member.avatarZoom,
      offsetX: member.avatarOffsetX,
      offsetY: member.avatarOffsetY,
      states,
      holidays,
      temporaryContract: member.temporaryContract,
      groupName: groupNameById.get(member.id) ?? 'Membres',
    };
  });

  const teamDays: (YearTeamDay & { belowMinimum: boolean })[] = data.window.days.map((date) => {
    const halves = (['MORNING', 'AFTERNOON'] as const).map((half) => data.presenceByDate.get(date)?.[half]);
    const evaluated = halves.flatMap((summary) => summary ? [{
      ...summary,
      shortfall: Math.max(0, summary.minimumRequired - (summary.scheduled - summary.away)),
    }] : []);
    const worst = evaluated.reduce<typeof evaluated[number] | null>((left, right) => {
      if (!left) return right;
      if (right.shortfall !== left.shortfall) return right.shortfall > left.shortfall ? right : left;
      const leftRatio = left.scheduled > 0 ? left.away / left.scheduled : -1;
      const rightRatio = right.scheduled > 0 ? right.away / right.scheduled : -1;
      if (rightRatio !== leftRatio) return rightRatio > leftRatio ? right : left;
      return right.scheduled > left.scheduled ? right : left;
    }, null);
    return {
      date,
      scheduled: worst?.scheduled ?? 0,
      away: worst?.away ?? 0,
      tentative: worst?.tentative ?? 0,
      belowMinimum: !!worst && worst.shortfall > 0 && worst.scheduled > 0,
      schoolHoliday: data.schoolHolidayByDate.has(date),
    };
  });

  const riskWindows = detectRiskWindows(teamDays.map((day) => ({
    date: day.date,
    scheduled: day.scheduled,
    away: day.away,
    minimumRequired: 0,
    belowMinimum: day.belowMinimum,
    schoolHoliday: day.schoolHoliday,
  })), {
    awayRatioThreshold: 0.5,
    minWindowDays: 3,
    mergeGapDays: 2,
  });

  const months = periodHeatmapLayout(data.window.start, data.window.end);
  const monthTitles = Object.fromEntries(months.map((block) => [block.month, monthName(block.month)]));
  const teamName = data.scope.kind === 'team'
    ? data.team?.name ?? 'Équipe'
    : data.scope.kind === 'all' ? 'Toutes les équipes'
      : data.scope.kind === 'mine' ? 'Mes équipes' : 'Mon calendrier';

  return (
    <CalendarYearHeatmap
      key={`${data.window.start}:${data.window.end}:${data.filteredMembers.map((member) => member.id).join(',')}`}
      periodLabel={calendarPeriodLabel(data.window)}
      months={months}
      windowStart={data.window.start}
      teamName={teamName}
      memberRows={memberRows}
      holidayMarkers={data.holidayMarkers}
      schoolHolidayByDate={[...data.schoolHolidayByDate.entries()]}
      monthTitles={monthTitles}
      today={data.today}
      teamDays={teamDays}
      riskWindows={riskWindows}
      initialMode={initialMode}
      initialDensity={initialDensity}
      dayHrefBase={dayHrefBase}
      coverageMode={data.team?.coverageMode ?? 'OFF'}
      showContractLegend={data.canSeeContract}
    />
  );
}
