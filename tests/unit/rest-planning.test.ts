import { describe, expect, it } from 'vitest';
import { defaultSchedule, type ScheduleDay } from '@/server/domain/duration';
import {
  computeRestPlanning,
  isEligibleRestLeaveType,
  restPlanningChannelsForStatus,
  REST_PLANNING_ENGINE_VERSION,
  type RestLeaveInput,
  type RestPlanningInput,
} from '@/server/domain/rest-planning';

const TODAY = '2026-07-28';

function leave(
  startDate: string,
  endDate = startDate,
  startPart: RestLeaveInput['startPart'] = 'FULL',
  endPart: RestLeaveInput['endPart'] = startPart,
): RestLeaveInput {
  return { startDate, endDate, startPart, endPart };
}

function baseInput(overrides: Partial<RestPlanningInput> = {}): RestPlanningInput {
  return {
    today: TODAY,
    approvedLeaves: [],
    pendingLeaves: [],
    schedule: defaultSchedule(),
    holidays: new Set(),
    balance: {
      entitled: 25,
      consumed: 8,
      reserved: 2,
      available: 15,
      accountCount: 1,
    },
    observedFrom: '2025-07-28',
    scheduleSource: 'configured',
    ...overrides,
  };
}

function noWednesday(): ScheduleDay[] {
  return defaultSchedule().map((day) => (
    day.weekday === 3
      ? { ...day, working: false, morningWorking: false, afternoonWorking: false }
      : day
  ));
}

describe('assistant de planification des pauses', () => {
  it('publie une formule versionnée sans score unique', () => {
    const result = computeRestPlanning(baseInput());
    expect(result.engineVersion).toBe(REST_PLANNING_ENGINE_VERSION);
    expect(result).not.toHaveProperty('score');
    expect(result.horizons.map((horizon) => horizon.days)).toEqual([30, 60, 90]);
  });

  it('verrouille l’éligibilité au marqueur explicite et aux types publics actifs', () => {
    expect(isEligibleRestLeaveType({
      active: true,
      countsAsRest: true,
      privacyLevel: 'PUBLIC',
    })).toBe(true);
    expect(isEligibleRestLeaveType({
      active: true,
      countsAsRest: false,
      privacyLevel: 'PUBLIC',
    })).toBe(false);
    expect(isEligibleRestLeaveType({
      active: true,
      countsAsRest: true,
      privacyLevel: 'MASKED',
    })).toBe(false);
    expect(isEligibleRestLeaveType({
      active: true,
      countsAsRest: true,
      privacyLevel: 'SENSITIVE',
    })).toBe(false);
  });

  it('conserve annulation/raccourcissement en attente dans les faits approuvés', () => {
    expect(restPlanningChannelsForStatus('APPROVED')).toEqual({
      approved: true,
      pendingKind: null,
    });
    expect(restPlanningChannelsForStatus('CANCELLATION_PENDING')).toEqual({
      approved: true,
      pendingKind: 'cancellation',
    });
    expect(restPlanningChannelsForStatus('SHORTEN_PENDING')).toEqual({
      approved: true,
      pendingKind: 'shortening',
    });
    expect(restPlanningChannelsForStatus('PENDING')).toEqual({
      approved: false,
      pendingKind: 'request',
    });
  });

  it('retrouve une coupure significative et inclut le week-end sans le facturer', () => {
    const result = computeRestPlanning(baseInput({
      // Vendredi 17 → mardi 21 : 3 jours posés, 5 jours civils.
      approvedLeaves: [leave('2026-07-17', '2026-07-21')],
    }));
    expect(result.lastSignificantBreak).toMatchObject({
      leaveStart: '2026-07-17',
      leaveEnd: '2026-07-21',
      calendarStart: '2026-07-17',
      calendarEnd: '2026-07-21',
      leaveDays: 3,
      calendarDays: 5,
      adjacentNonWorkingDays: 2,
      daysSinceEnd: 7,
    });
    expect(result.rules.map((rule) => rule.code)).toContain('LAST_SIGNIFICANT_BREAK');
  });

  it('étend une coupure passée au week-end et au férié adjacents', () => {
    const result = computeRestPlanning(baseInput({
      approvedLeaves: [leave('2026-07-24')], // vendredi
      holidays: new Set(['2026-07-27']), // lundi
      config: { significantBreakMinDays: 0.5 },
    }));
    expect(result.lastSignificantBreak).toMatchObject({
      leaveDays: 1,
      calendarStart: '2026-07-24',
      calendarEnd: '2026-07-27',
      calendarDays: 4,
      adjacentNonWorkingDays: 3,
      daysSinceEnd: 1,
    });
  });

  it('compte les demi-journées par union et ne double pas les chevauchements', () => {
    const result = computeRestPlanning(baseInput({
      approvedLeaves: [
        leave('2026-07-30'),
        leave('2026-07-30', '2026-07-30', 'MORNING', 'MORNING'),
      ],
    }));
    expect(result.horizons[0]?.approvedDays).toBe(1);
    expect(result.horizons[0]?.breakCount).toBe(1);
  });

  it('calcule distinctement les horizons 30, 60 et 90 jours', () => {
    const result = computeRestPlanning(baseInput({
      approvedLeaves: [
        leave('2026-08-03', '2026-08-05'), // 3 j, dans les 30
        leave('2026-08-20'), // +1 j, dans les 30
        leave('2026-09-15'), // +1 j, dans les 60
        leave('2026-10-15'), // +1 j, dans les 90
      ],
    }));
    expect(result.horizons).toEqual([
      expect.objectContaining({ days: 30, approvedDays: 4 }),
      expect.objectContaining({ days: 60, approvedDays: 5 }),
      expect.objectContaining({ days: 90, approvedDays: 6 }),
    ]);
    expect(result.fragmentation.pattern).toBe('mixed');
  });

  it('garde les demandes en attente totalement séparées du planning approuvé', () => {
    const result = computeRestPlanning(baseInput({
      pendingLeaves: [leave('2026-08-03', '2026-08-05')],
    }));
    expect(result.horizons.find((horizon) => horizon.days === 90)?.approvedDays).toBe(0);
    expect(result.pending).toEqual({
      requestCount90: 1,
      newRequestCount90: 1,
      modificationCount90: 0,
      cancellationCount90: 0,
      shorteningCount90: 0,
      requestedDays90: 3,
      nextStart: '2026-08-03',
    });
    expect(result.state).toBe('no_approved_break');
    expect(result.rules.map((rule) => rule.code)).toContain('PENDING_SEPARATE');
  });

  it('signale les modifications en attente sans les compter comme nouveaux jours demandés', () => {
    const effective = leave('2026-08-03', '2026-08-05');
    const result = computeRestPlanning(baseInput({
      approvedLeaves: [effective],
      pendingLeaves: [
        { ...effective, kind: 'cancellation' },
        { ...leave('2026-08-20', '2026-08-21'), kind: 'shortening' },
      ],
    }));
    expect(result.horizons.find((horizon) => horizon.days === 90)?.approvedDays).toBe(3);
    expect(result.pending).toMatchObject({
      requestCount90: 2,
      newRequestCount90: 0,
      modificationCount90: 2,
      cancellationCount90: 1,
      shorteningCount90: 1,
      requestedDays90: 0,
    });
  });

  it('relie deux jours posés séparés uniquement par un jour non travaillé individuel', () => {
    const result = computeRestPlanning(baseInput({
      schedule: noWednesday(),
      // Mardi → jeudi, le mercredi non travaillé ne casse pas la coupure.
      approvedLeaves: [leave('2026-08-04', '2026-08-06')],
      config: { significantBreakMinDays: 2 },
    }));
    expect(result.nextApprovedBreak).toMatchObject({
      leaveStart: '2026-08-04',
      leaveEnd: '2026-08-06',
      leaveDays: 2,
      calendarDays: 3,
      adjacentNonWorkingDays: 1,
      significant: true,
    });
    expect(result.dataQuality.scheduleDaysPerWeek).toBe(4);
    expect(result.rules.map((rule) => rule.code)).toContain('PART_TIME_CONFIGURED');
  });

  it('ne relie pas deux demi-journées si un créneau travaillé les sépare', () => {
    const result = computeRestPlanning(baseInput({
      approvedLeaves: [
        leave('2026-07-31', '2026-07-31', 'AFTERNOON', 'AFTERNOON'),
        leave('2026-08-03', '2026-08-03', 'AFTERNOON', 'AFTERNOON'),
      ],
    }));
    expect(result.horizons[0]).toMatchObject({
      approvedDays: 1,
      breakCount: 2,
      longestBreakDays: 0.5,
    });
    expect(result.fragmentation.pattern).toBe('short_only');
    expect(result.state).toBe('short_breaks_only');
  });

  it('signale explicitement un historique insuffisant sans interpréter le planning', () => {
    const result = computeRestPlanning(baseInput({
      observedFrom: '2026-07-01',
      approvedLeaves: [leave('2026-08-03', '2026-08-07')],
    }));
    expect(result.confidence).toBe('insufficient');
    expect(result.state).toBe('data_insufficient');
    expect(result.rules[0]?.code).toBe('DATA_INSUFFICIENT');
  });

  it('dégrade la confiance avec un rythme par défaut ou un solde absent', () => {
    const standard = computeRestPlanning(baseInput({ scheduleSource: 'default' }));
    const noBalance = computeRestPlanning(baseInput({ balance: null }));
    expect(standard.confidence).toBe('limited');
    expect(standard.rules.map((rule) => rule.code)).toContain('SCHEDULE_DEFAULT');
    expect(noBalance.confidence).toBe('limited');
    expect(noBalance.rules.map((rule) => rule.code)).toContain('BALANCE_MISSING');
  });

  it('ignore proprement un enregistrement incohérent et le rend visible dans la qualité', () => {
    const result = computeRestPlanning(baseInput({
      approvedLeaves: [
        leave('2026-08-05', '2026-08-03'),
        leave('2026-08-10'),
      ],
    }));
    expect(result.dataQuality.validApprovedRecords).toBe(1);
    expect(result.dataQuality.invalidRecords).toBe(1);
    expect(result.confidence).toBe('limited');
    expect(result.rules.map((rule) => rule.code)).toContain('INVALID_SOURCE_RECORDS');
  });

  it('restitue les soldes et réservations comme faits sans les convertir en score', () => {
    const result = computeRestPlanning(baseInput());
    expect(result.balance).toEqual({
      entitled: 25,
      consumed: 8,
      reserved: 2,
      available: 15,
      accountCount: 1,
    });
    expect(result.rules.find((rule) => rule.code === 'BALANCE_FACTS')?.detail)
      .toContain('15 j disponibles');
  });
});
