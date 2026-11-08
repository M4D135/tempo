import { describe, expect, it } from 'vitest';
import {
  mergeCoverageResults,
  minimumRequiredForTeamSlot,
  simulateCoverage,
  type CoverageMember,
} from '@/server/domain/coverage';
import { defaultSchedule } from '@/server/domain/duration';

// Semaine du lundi 2026-07-20 au vendredi 2026-07-24.

function member(id: string, absences: CoverageMember['absences'] = []): CoverageMember {
  return { id, displayName: id, schedule: defaultSchedule(), absences };
}

const okTeam = { name: 'Plateforme', minimumAvailable: 2, mode: 'WARN' as const };

describe('simulation de couverture', () => {
  it('ne compte pas un détenteur dont la qualification expire avant le jour du congé', () => {
    const result = simulateCoverage({ startDate: '2026-07-20', endDate: '2026-07-21', requesterId: 'a', members: [member('a'), member('b')], team: null,
      skills: [{ name: 'Habilitation', minimumAvailable: 1, mode: 'BLOCK', holderIds: ['a', 'b'], holderValidity: { b: [{ startsOn: null, endsOn: '2026-07-20' }] } }], sensitivePeriods: [] });
    expect(result.blocked).toBe(true);
    expect(result.alerts.find((alert) => alert.code === 'skill_coverage')?.message).toContain('21 juil.');
  });
  it('ne fait pas dépendre une absence d’une qualification déjà expirée du demandeur', () => {
    const result = simulateCoverage({ startDate: '2026-07-20', endDate: '2026-07-21', requesterId: 'a', members: [member('a')], team: null,
      skills: [{ name: 'Habilitation', minimumAvailable: 1, mode: 'BLOCK', holderIds: ['a'], requesterValidity: [{ startsOn: null, endsOn: '2026-07-19' }] }], sensitivePeriods: [] });
    expect(result.alerts.some((alert) => alert.code === 'skill_coverage')).toBe(false);
  });
  it('couverture suffisante : message positif', () => {
    const r = simulateCoverage({
      startDate: '2026-07-20', endDate: '2026-07-21',
      requesterId: 'a',
      members: [member('a'), member('b'), member('c'), member('d')],
      team: okTeam, skills: [], sensitivePeriods: [],
    });
    expect(r.blocked).toBe(false);
    expect(r.alerts).toEqual([expect.objectContaining({ code: 'coverage_ok', level: 'info' })]);
    expect(r.worst?.available).toBe(3);
  });

  it('minimum non respecté : avertissement (scénario 14 lite)', () => {
    const r = simulateCoverage({
      startDate: '2026-07-20', endDate: '2026-07-21',
      requesterId: 'a',
      members: [
        member('a'),
        member('b', [{ startDate: '2026-07-20', endDate: '2026-07-22', status: 'APPROVED' }]),
        member('c'),
      ],
      team: okTeam, skills: [], sensitivePeriods: [],
    });
    expect(r.blocked).toBe(false);
    const alert = r.alerts.find((a) => a.code === 'team_coverage');
    expect(alert?.level).toBe('warn');
    expect(alert?.message).toContain('1 personne disponible');
  });

  it('mode blocage', () => {
    const r = simulateCoverage({
      startDate: '2026-07-20', endDate: '2026-07-20',
      requesterId: 'a',
      members: [
        member('a'),
        member('b', [{ startDate: '2026-07-20', endDate: '2026-07-20', status: 'PENDING' }]),
      ],
      team: { name: 'Support', minimumAvailable: 1, mode: 'BLOCK' },
      skills: [], sensitivePeriods: [],
    });
    expect(r.blocked).toBe(true);
  });

  it('applique un seuil de 30 % de l’effectif planifié', () => {
    const existingAbsence = [{
      startDate: '2026-07-20',
      endDate: '2026-07-20',
      status: 'APPROVED' as const,
    }];
    const r = simulateCoverage({
      startDate: '2026-07-20',
      endDate: '2026-07-20',
      requesterId: 'a',
      members: [
        member('a'),
        ...['b', 'c', 'd', 'e', 'f', 'g', 'h'].map((id) => member(id, existingAbsence)),
        member('i'),
        member('j'),
      ],
      team: {
        name: 'Agence',
        minimumAvailable: 0,
        thresholdType: 'PERCENT',
        minimumAvailablePercent: 30,
        mode: 'WARN',
      },
      skills: [],
      sensitivePeriods: [],
    });

    expect(r.alerts).toEqual(expect.arrayContaining([
      expect.objectContaining({
        code: 'team_coverage',
        message: expect.stringContaining('30 %'),
      }),
    ]));
    expect(r.alerts[0]?.message).toContain('3 personnes');
  });

  it('arrondit le minimum proportionnel à la personne supérieure', () => {
    expect(minimumRequiredForTeamSlot({
      name: 'Agence',
      minimumAvailable: 0,
      thresholdType: 'PERCENT',
      minimumAvailablePercent: 30,
      mode: 'WARN',
    }, 7)).toBe(3);
    expect(minimumRequiredForTeamSlot({
      name: 'Agence',
      minimumAvailable: 0,
      thresholdType: 'PERCENT',
      minimumAvailablePercent: 30,
      mode: 'WARN',
    }, 1)).toBe(1);
  });

  it('évalue un seuil proportionnel séparément le matin et l’après-midi', () => {
    const r = simulateCoverage({
      startDate: '2026-07-20',
      endDate: '2026-07-20',
      requesterId: 'a',
      requesterStartPart: 'MORNING',
      requesterEndPart: 'MORNING',
      members: [
        member('a'),
        member('b', [{
          startDate: '2026-07-20',
          endDate: '2026-07-20',
          startPart: 'MORNING',
          endPart: 'MORNING',
          status: 'APPROVED',
        }]),
        member('c'),
      ],
      team: {
        name: 'SAM',
        minimumAvailable: 0,
        thresholdType: 'PERCENT',
        minimumAvailablePercent: 60,
        mode: 'WARN',
      },
      skills: [],
      sensitivePeriods: [],
    });

    expect(r.days).toEqual([
      expect.objectContaining({ part: 'MORNING', scheduled: 3, available: 1 }),
    ]);
    expect(r.alerts.find((alert) => alert.code === 'team_coverage')?.message)
      .toContain('matin');
  });

  it('compétence critique sans détenteur restant (scénario 14)', () => {
    const r = simulateCoverage({
      startDate: '2026-07-20', endDate: '2026-07-20',
      requesterId: 'a',
      members: [member('a'), member('b'), member('c')],
      team: null,
      skills: [{ name: 'PostgreSQL', minimumAvailable: 1, mode: 'WARN', holderIds: ['a'] }],
      sensitivePeriods: [],
    });
    const alert = r.alerts.find((x) => x.code === 'skill_coverage');
    expect(alert?.message).toContain('sans personne référente pour PostgreSQL');
  });

  it('compétence encore couverte par un autre détenteur : pas d’alerte', () => {
    const r = simulateCoverage({
      startDate: '2026-07-20', endDate: '2026-07-20',
      requesterId: 'a',
      members: [member('a'), member('b')],
      team: null,
      skills: [{ name: 'Réseau', minimumAvailable: 1, mode: 'WARN', holderIds: ['a', 'b'] }],
      sensitivePeriods: [],
    });
    expect(r.alerts.find((x) => x.code === 'skill_coverage')).toBeUndefined();
  });

  it('détenteur de compétence absent en même temps', () => {
    const r = simulateCoverage({
      startDate: '2026-07-20', endDate: '2026-07-20',
      requesterId: 'a',
      members: [
        member('a'),
        member('b', [{ startDate: '2026-07-20', endDate: '2026-07-20', status: 'APPROVED' }]),
      ],
      team: null,
      skills: [{ name: 'Kubernetes', minimumAvailable: 1, mode: 'BLOCK', holderIds: ['a', 'b'] }],
      sensitivePeriods: [],
    });
    expect(r.blocked).toBe(true);
  });

  it('période sensible chevauchante', () => {
    const r = simulateCoverage({
      startDate: '2026-07-20', endDate: '2026-07-22',
      requesterId: 'a',
      members: [member('a'), member('b')],
      team: null, skills: [],
      sensitivePeriods: [
        { title: 'Mise en production ERP', startDate: '2026-07-22', endDate: '2026-07-23', mode: 'WARN' },
      ],
    });
    const alert = r.alerts.find((x) => x.code === 'sensitive_period');
    expect(alert?.message).toContain('Mise en production ERP');
  });

  it('le week-end n’entre pas dans le calcul', () => {
    const r = simulateCoverage({
      startDate: '2026-07-25', endDate: '2026-07-26',
      requesterId: 'a',
      members: [member('a'), member('b')],
      team: okTeam, skills: [], sensitivePeriods: [],
    });
    expect(r.days).toHaveLength(0);
    expect(r.blocked).toBe(false);
  });

  it('ne compte pas un membre comme planifié un jour férié sur son site', () => {
    const r = simulateCoverage({
      startDate: '2026-07-20',
      endDate: '2026-07-20',
      requesterId: 'a',
      members: [
        member('a'),
        { ...member('b'), holidays: ['2026-07-20'] },
        member('c'),
      ],
      team: { name: 'Support', minimumAvailable: 1, mode: 'WARN' },
      skills: [],
      sensitivePeriods: [],
    });

    expect(r.days).toEqual([
      expect.objectContaining({ part: 'MORNING', scheduled: 2, available: 1 }),
      expect.objectContaining({ part: 'AFTERNOON', scheduled: 2, available: 1 }),
    ]);
  });

  it('pondère les demi-journées à 0,5', () => {
    const r = simulateCoverage({
      startDate: '2026-07-20',
      endDate: '2026-07-20',
      requesterId: 'a',
      requesterStartPart: 'MORNING',
      requesterEndPart: 'MORNING',
      members: [
        member('a'),
        member('b', [{
          startDate: '2026-07-20',
          endDate: '2026-07-20',
          startPart: 'AFTERNOON',
          endPart: 'AFTERNOON',
          status: 'APPROVED',
        }]),
        member('c'),
      ],
      team: { name: 'Support', minimumAvailable: 2, mode: 'WARN' },
      skills: [],
      sensitivePeriods: [],
    });
    expect(r.worst?.absent).toBe(1);
    expect(r.worst?.available).toBe(2);
    expect(r.blocked).toBe(false);
  });

  it('distingue deux absences sur la même demi-journée', () => {
    const r = simulateCoverage({
      startDate: '2026-07-20',
      endDate: '2026-07-20',
      requesterId: 'a',
      requesterStartPart: 'MORNING',
      requesterEndPart: 'MORNING',
      members: [
        member('a'),
        member('b', [{
          startDate: '2026-07-20',
          endDate: '2026-07-20',
          startPart: 'MORNING',
          endPart: 'MORNING',
          status: 'APPROVED',
        }]),
        member('c'),
      ],
      team: { name: 'Support', minimumAvailable: 2, mode: 'WARN' },
      skills: [],
      sensitivePeriods: [],
    });
    expect(r.days).toHaveLength(1);
    expect(r.worst).toMatchObject({
      part: 'MORNING',
      absent: 2,
      available: 1,
    });
    expect(r.alerts.find((alert) => alert.code === 'team_coverage')?.message).toContain('matin');
  });

  it('respecte un rythme de travail limité à l’après-midi', () => {
    const afternoonOnly = defaultSchedule().map((day) => (
      day.weekday === 1
        ? { ...day, morningWorking: false, afternoonWorking: true }
        : day
    ));
    const r = simulateCoverage({
      startDate: '2026-07-20',
      endDate: '2026-07-20',
      requesterId: 'a',
      requesterStartPart: 'FULL',
      requesterEndPart: 'FULL',
      members: [
        { ...member('a'), schedule: afternoonOnly },
        member('b'),
      ],
      team: { name: 'Support', minimumAvailable: 1, mode: 'WARN' },
      skills: [],
      sensitivePeriods: [],
    });
    expect(r.days).toEqual([
      expect.objectContaining({ part: 'AFTERNOON', scheduled: 2, absent: 1, available: 1 }),
    ]);
  });
});

describe('couverture multi-équipe', () => {
  it('ne planifie un membre secondaire que pendant son rattachement', () => {
    const result = simulateCoverage({
      startDate: '2026-07-20',
      endDate: '2026-07-22',
      requesterId: 'a',
      members: [
        member('a'),
        {
          ...member('renfort'),
          activeFrom: '2026-07-21',
          activeUntil: '2026-07-21',
        },
      ],
      team: { name: 'Support', minimumAvailable: 1, mode: 'WARN' },
      skills: [],
      sensitivePeriods: [],
    });

    const morningByDate = new Map(
      result.days
        .filter((day) => day.part === 'MORNING')
        .map((day) => [day.date, day.scheduled]),
    );
    expect(morningByDate.get('2026-07-20')).toBe(1);
    expect(morningByDate.get('2026-07-21')).toBe(2);
    expect(morningByDate.get('2026-07-22')).toBe(1);
  });

  it('bloque l’ensemble dès qu’une des équipes concernées bloque', () => {
    const safe = simulateCoverage({
      startDate: '2026-07-20',
      endDate: '2026-07-20',
      requesterId: 'a',
      members: [member('a'), member('b')],
      team: { name: 'Produit', minimumAvailable: 1, mode: 'BLOCK' },
      skills: [],
      sensitivePeriods: [],
    });
    const blocked = simulateCoverage({
      startDate: '2026-07-20',
      endDate: '2026-07-20',
      requesterId: 'a',
      members: [member('a')],
      team: { name: 'Support', minimumAvailable: 1, mode: 'BLOCK' },
      skills: [],
      sensitivePeriods: [],
    });

    const merged = mergeCoverageResults([safe, blocked]);
    expect(merged.blocked).toBe(true);
    expect(merged.alerts).toEqual(expect.arrayContaining([
      expect.objectContaining({
        level: 'block',
        message: expect.stringContaining('Support'),
      }),
    ]));
  });
});
