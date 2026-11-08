import { describe, expect, it } from 'vitest';
import {
  buildPersonalExport,
  correctionPoints,
  PERSONAL_EXPORT_FORMAT,
  PERSONAL_EXPORT_TEMPORARY_CONTRACT_NOTE,
  personalExportFilename,
  type PersonalExportInput,
} from '@/server/domain/personal-export';

const at = (value: string) => new Date(value);
const unit = { code: 'CP', label: 'Congés payés', unit: 'DAYS' };

function input(overrides: Partial<PersonalExportInput> = {}): PersonalExportInput {
  return {
    generatedAt: at('2031-03-04T08:00:00.000Z'),
    person: {
      id: 'me', email: 'moi@example.invalid', firstName: 'Camille', lastName: 'Durand', displayName: null,
      role: 'EMPLOYEE', status: 'ACTIVE', locale: 'fr-FR', timezone: 'Europe/Paris', birthDate: '1990-05-17',
      birthdayVisible: false, temporaryContract: false, createdAt: at('2030-01-02T09:00:00.000Z'), organization: 'Organisation',
      primaryTeam: 'Accueil', manager: { firstName: 'Paul', lastName: 'Martin', displayName: null }, site: null, workSchedule: null,
    },
    leaveRequests: [],
    balanceAccounts: [],
    balanceAdjustmentRequests: [],
    attendancePunches: [],
    attendanceCorrections: [],
    attendanceDayApprovals: [],
    departureOrders: [],
    leaveEntitlementCases: [],
    ...overrides,
  };
}

describe('export personnel consolidé (constat R3)', () => {
  it('produit un document versionné, daté en UTC, avec le profil et des notes lisibles', () => {
    const document = buildPersonalExport(input());
    expect(document.format).toBe(PERSONAL_EXPORT_FORMAT);
    expect(document.generatedAt).toBe('2031-03-04T08:00:00.000Z');
    expect(document.person).toMatchObject({ id: 'me', email: 'moi@example.invalid', manager: 'Paul Martin',
      createdAt: '2030-01-02T09:00:00.000Z', birthDate: '1990-05-17' });
    expect(document.notes.join(' ')).toContain('AAAA-MM-JJ');
    expect(document.notes.join(' ')).not.toMatch(/conform/i);
    // Relecture croisée (défaut 16) : pas de liste fermée des exclusions ni
    // de promesse de « tout » ce que Tempo conserve.
    expect(document.notes.join(' ')).not.toMatch(/conserve à votre nom|Le planning, la messagerie et les notifications ne figurent/);
    expect(document.notes.join(' ')).toMatch(/Les autres données vous concernant \(planning, échanges de service, délégations, abonnements au calendrier/);
    expect(document.counts).toEqual({ leaveRequests: 0, balanceAccounts: 0, balanceTransactions: 0,
      balanceAdjustmentRequests: 0, attendancePunches: 0, attendanceCorrections: 0, attendanceDayApprovals: 0, departureOrders: 0, leaveEntitlementCases: 0 });
  });

  it('restitue le statut « Contrat temporaire » de la fiche avec sa signification (R7)', () => {
    const base = input();
    const marked = buildPersonalExport(input({ person: { ...base.person, temporaryContract: true } }));
    expect(marked.person.temporaryContract).toBe(true);
    expect(buildPersonalExport(base).person.temporaryContract).toBe(false);
    // La signification accompagne toujours le champ, qu'il soit vrai ou faux.
    for (const document of [marked, buildPersonalExport(base)]) {
      expect(document.notes).toContain(PERSONAL_EXPORT_TEMPORARY_CONTRACT_NOTE);
    }
    expect(PERSONAL_EXPORT_TEMPORARY_CONTRACT_NOTE).toContain('temporaryContract');
    expect(PERSONAL_EXPORT_TEMPORARY_CONTRACT_NOTE).toContain('repère discret dans le calendrier, visible par les responsables et l’administration');
    expect(PERSONAL_EXPORT_TEMPORARY_CONTRACT_NOTE).toContain('ne modifie ni vos droits à congés ni vos soldes');
  });

  it('rend au titulaire ses demandes, son propre motif et les seuls noms utiles des autres', () => {
    const document = buildPersonalExport(input({
      leaveRequests: [
        {
          id: 'r2', leaveType: unit, startDate: '2031-05-02', endDate: '2031-05-02', startPart: 'FULL', endPart: 'FULL',
          chargedQuantity: 1, status: 'DRAFT', publicComment: null, privateReason: null, handoverNote: null, backup: null,
          submittedAt: null, decidedAt: null, createdAt: at('2031-03-01T10:00:00.000Z'), updatedAt: at('2031-03-01T10:00:00.000Z'),
          approvalSteps: [], events: [],
        },
        {
          id: 'r1', leaveType: unit, startDate: '2031-04-01', endDate: '2031-04-02', startPart: 'AFTERNOON', endPart: 'FULL',
          chargedQuantity: 1.5, status: 'APPROVED', publicComment: 'Vacances', privateReason: 'Mon motif', handoverNote: 'Dossiers',
          backup: { firstName: 'Léa', lastName: 'Robin', displayName: 'Léa R.' },
          submittedAt: at('2031-03-02T10:00:00.000Z'), decidedAt: at('2031-03-03T10:00:00.000Z'),
          createdAt: at('2031-03-02T09:00:00.000Z'), updatedAt: at('2031-03-03T10:00:00.000Z'),
          approvalSteps: [
            { sequence: 2, status: 'APPROVED', approver: { firstName: 'Admin', lastName: null, displayName: null }, delegated: false, comment: null, actedAt: at('2031-03-03T10:00:00.000Z') },
            { sequence: 1, status: 'APPROVED', approver: { firstName: 'Paul', lastName: 'Martin', displayName: null }, delegated: true, comment: 'Bon repos', actedAt: at('2031-03-02T12:00:00.000Z') },
          ],
          events: [
            { type: 'approved', createdAt: at('2031-03-03T10:00:00.000Z') },
            { type: 'submitted', createdAt: at('2031-03-02T10:00:00.000Z') },
          ],
        },
      ],
    }));
    expect(document.leaveRequests.map((request) => request.id)).toEqual(['r1', 'r2']);
    const [first] = document.leaveRequests;
    expect(first).toMatchObject({ privateReason: 'Mon motif', handoverNote: 'Dossiers', backup: 'Léa R.', chargedQuantity: 1.5,
      startPart: 'AFTERNOON', submittedAt: '2031-03-02T10:00:00.000Z' });
    expect(first.approvalSteps).toEqual([
      { sequence: 1, status: 'APPROVED', approver: 'Paul Martin', delegated: true, comment: 'Bon repos', actedAt: '2031-03-02T12:00:00.000Z' },
      { sequence: 2, status: 'APPROVED', approver: 'Admin', delegated: false, comment: null, actedAt: '2031-03-03T10:00:00.000Z' },
    ]);
    expect(first.events).toEqual([
      { type: 'submitted', at: '2031-03-02T10:00:00.000Z' },
      { type: 'approved', at: '2031-03-03T10:00:00.000Z' },
    ]);
  });

  it('ne recopie aucun texte d’une demande transférée depuis une autre personne (relecture)', () => {
    const transferred = {
      id: 'legacy', leaveType: unit, startDate: '2031-06-02', endDate: '2031-06-03', startPart: 'FULL', endPart: 'FULL',
      chargedQuantity: 2, status: 'APPROVED', publicComment: 'Texte du partant', privateReason: 'Motif du partant', handoverNote: 'Consignes du partant',
      backup: null, submittedAt: null, decidedAt: null, createdAt: at('2031-03-01T10:00:00.000Z'), updatedAt: at('2031-03-01T10:00:00.000Z'),
      approvalSteps: [{ sequence: 1, status: 'APPROVED', approver: { firstName: 'Paul', lastName: 'Martin', displayName: null }, delegated: false, comment: 'Avis adressé au partant', actedAt: null }],
      events: [{ type: 'transferred_on_offboard', createdAt: at('2031-04-01T10:00:00.000Z') }],
      transferredOnOffboarding: true,
    };
    const document = buildPersonalExport(input({ leaveRequests: [transferred] }));
    expect(document.leaveRequests[0]).toMatchObject({ id: 'legacy', startDate: '2031-06-02', transferredOnOffboarding: true,
      privateReason: null, publicComment: null, handoverNote: null });
    expect(document.leaveRequests[0].approvalSteps[0]).toMatchObject({ approver: 'Paul Martin', comment: null });
    expect(JSON.stringify(document)).not.toMatch(/partant/);
    expect(document.notes.join(' ')).toMatch(/transférée/);
    // Sans transfert, la note n'apparaît pas.
    expect(buildPersonalExport(input()).notes.join(' ')).not.toMatch(/transférée/);
  });

  it('résume chaque compte avec la règle du grand livre et garde ses écritures', () => {
    const document = buildPersonalExport(input({
      balanceAccounts: [{
        leaveType: unit, periodStart: '2031-01-01', periodEnd: '2031-12-31', locked: false, frozen: false,
        transactions: [
          { id: 't2', type: 'RESERVATION', quantity: -1.5, effectiveDate: '2031-04-01', reason: null, requestId: 'r1', createdAt: at('2031-03-02T10:00:00.000Z') },
          { id: 't1', type: 'ALLOCATION', quantity: 25, effectiveDate: '2031-01-01', reason: 'Dotation annuelle', requestId: null, createdAt: at('2031-01-01T00:00:00.000Z') },
          { id: 't3', type: 'RESERVATION_RELEASE', quantity: 1.5, effectiveDate: '2031-04-01', reason: null, requestId: 'r1', createdAt: at('2031-03-03T10:00:00.000Z') },
          { id: 't4', type: 'CONSUMPTION', quantity: -1.5, effectiveDate: '2031-04-01', reason: null, requestId: 'r1', createdAt: at('2031-03-03T10:00:00.000Z') },
        ],
      }],
    }));
    const [account] = document.balances;
    expect(account.period).toEqual({ start: '2031-01-01', end: '2031-12-31' });
    expect(account.summary).toMatchObject({ entitled: 25, reserved: 0, consumed: 1.5, available: 23.5 });
    expect(account.transactions.map((t) => t.type)).toEqual(['ALLOCATION', 'RESERVATION', 'RESERVATION_RELEASE', 'CONSUMPTION']);
    expect(document.counts).toMatchObject({ balanceAccounts: 1, balanceTransactions: 4 });
  });

  it('restitue pointages, corrections et journées validées sans identifiant d’autrui', () => {
    const document = buildPersonalExport(input({
      attendancePunches: [
        { team: 'Accueil', kind: 'OUT', occurredAt: at('2031-03-03T16:00:00.000Z'), recordedAt: at('2031-03-03T16:00:01.000Z'), workDate: '2031-03-03', timeZone: 'Europe/Paris', source: 'WEB' },
        { team: 'Accueil', kind: 'IN', occurredAt: at('2031-03-03T07:00:00.000Z'), recordedAt: at('2031-03-03T07:00:01.000Z'), workDate: '2031-03-03', timeZone: 'Europe/Paris', source: 'DEVICE' },
      ],
      attendanceCorrections: [
        { id: 'c1', team: 'Accueil', workDate: '2031-03-03', timeZone: 'Europe/Paris', reason: 'Oubli de sortie', status: 'APPROVED',
          proposedPunches: { points: [{ kind: 'OUT', at: Date.parse('2031-03-03T16:00:00.000Z') }, { kind: 'IN', at: Date.parse('2031-03-03T07:00:00.000Z') }], sourcePunchIds: ['p1'] },
          requestedBySelf: true, requestedBy: { firstName: 'Camille', lastName: 'Durand', displayName: null },
          reviewedBy: { firstName: 'Paul', lastName: 'Martin', displayName: null }, reviewComment: 'Vu', reviewedAt: at('2031-03-04T07:00:00.000Z'), createdAt: at('2031-03-03T18:00:00.000Z') },
        { id: 'c0', team: null, workDate: '2031-03-02', timeZone: 'Europe/Paris', reason: 'Saisie par le responsable', status: 'PENDING',
          proposedPunches: [{ kind: 'IN', at: Date.parse('2031-03-02T07:00:00.000Z') }],
          requestedBySelf: false, requestedBy: { firstName: 'Paul', lastName: 'Martin', displayName: null },
          reviewedBy: null, reviewComment: null, reviewedAt: null, createdAt: at('2031-03-02T18:00:00.000Z') },
      ],
      attendanceDayApprovals: [{ team: 'Accueil', workDate: '2031-03-03', approvedMilliseconds: BigInt(9 * 3_600_000 + 30_000), approvedAt: at('2031-03-04T07:00:00.000Z') }],
    }));
    expect(document.attendance.punches.map((punch) => punch.kind)).toEqual(['IN', 'OUT']);
    expect(document.attendance.corrections.map((correction) => correction.id)).toEqual(['c0', 'c1']);
    expect(document.attendance.corrections[1]).toMatchObject({ requestedBySelf: true, requestedBy: null, reviewedBy: 'Paul Martin',
      proposedPunches: [{ kind: 'IN', at: '2031-03-03T07:00:00.000Z' }, { kind: 'OUT', at: '2031-03-03T16:00:00.000Z' }] });
    expect(document.attendance.corrections[0]).toMatchObject({ requestedBySelf: false, requestedBy: 'Paul Martin',
      proposedPunches: [{ kind: 'IN', at: '2031-03-02T07:00:00.000Z' }] });
    expect(document.attendance.dayApprovals).toEqual([{ workDate: '2031-03-03', team: 'Accueil', approvedMinutes: 540.5, approvedAt: '2031-03-04T07:00:00.000Z' }]);
    expect(JSON.stringify(document)).not.toContain('sourcePunchIds');
  });

  it('écarte un point de correction illisible sans faire échouer l’export', () => {
    expect(correctionPoints(null)).toEqual([]);
    expect(correctionPoints({ points: 'non' })).toEqual([]);
    expect(correctionPoints([{ kind: 'IN', at: 0 }, { kind: 'NAP', at: 1 }, { kind: 'OUT', at: 1.5 }, null, 'x']))
      .toEqual([{ kind: 'IN', at: '1970-01-01T00:00:00.000Z' }]);
  });

  it('se sérialise de façon stable et nomme le fichier sans donnée personnelle', () => {
    expect(JSON.stringify(buildPersonalExport(input()))).toBe(JSON.stringify(buildPersonalExport(input())));
    expect(personalExportFilename('2031-03-04')).toBe('tempo-mes-donnees-2031-03-04.json');
  });

  it('additionne les soldes au centième, comme l’écran, sans bruit de virgule flottante (relecture croisée)', () => {
    const accrual = (i: number) => ({ id: `t${String(i).padStart(2, '0')}`, type: 'ACCRUAL' as const, quantity: 2.08,
      effectiveDate: `2031-${String(i + 1).padStart(2, '0')}-01`, reason: null, requestId: null, createdAt: new Date(Date.UTC(2031, i, 1)) });
    const document = buildPersonalExport(input({ balanceAccounts: [{ leaveType: unit, periodStart: '2031-01-01', periodEnd: '2031-12-31',
      locked: false, frozen: false, transactions: [
        ...Array.from({ length: 12 }, (_, i) => accrual(i)),
        { id: 'u1', type: 'RESERVATION', quantity: -0.1, effectiveDate: '2031-06-01', reason: null, requestId: 'r', createdAt: new Date(Date.UTC(2031, 5, 2)) },
        { id: 'u2', type: 'RESERVATION', quantity: -0.2, effectiveDate: '2031-06-02', reason: null, requestId: 'r', createdAt: new Date(Date.UTC(2031, 5, 3)) },
        { id: 'u3', type: 'ADJUSTMENT', quantity: 0.1, effectiveDate: '2031-06-03', reason: 'Correction', requestId: null, createdAt: new Date(Date.UTC(2031, 5, 4)) },
        { id: 'u4', type: 'ADJUSTMENT', quantity: 0.2, effectiveDate: '2031-06-04', reason: 'Correction', requestId: null, createdAt: new Date(Date.UTC(2031, 5, 5)) },
      ] }] }));
    expect(document.balances[0].summary).toEqual({ entitled: 24.96, adjusted: 0.3, reserved: 0.3, consumed: 0, expired: 0, carriedOut: 0, available: 24.96 });
  });

  it('inclut la place dans les ordres des départs, date d’information présentée comme déclarée', () => {
    const document = buildPersonalExport({
      ...input(),
      departureOrders: [
        { team: 'Accueil', periodStart: '2027-07-01', periodEnd: '2027-08-31', status: 'PUBLISHED', position: 2, informedOn: '2027-05-20' },
        { team: 'Accueil', periodStart: '2026-07-01', periodEnd: '2026-08-31', status: 'ARCHIVED', position: 1, informedOn: null },
      ],
    });
    expect(document.counts.departureOrders).toBe(2);
    expect(document.departureOrders).toEqual([
      { team: 'Accueil', periodStart: '2026-07-01', periodEnd: '2026-08-31', status: 'ARCHIVED', position: 1, informedOnDeclared: null },
      { team: 'Accueil', periodStart: '2027-07-01', periodEnd: '2027-08-31', status: 'PUBLISHED', position: 2, informedOnDeclared: '2027-05-20' },
    ]);
    expect(document.notes.join(' ')).toContain('ordres des départs');
  });
});
