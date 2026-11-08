import { describe, expect, it } from 'vitest';
import {
  APPROVAL_RIGHT_REQUIRED_MESSAGE,
  assessRecordingPolicy,
  canRecordLeaveType,
  consecutiveLimitMessage,
  directLeaveAudience,
  extraApprovalOutcome,
  extraApprovalRefusal,
  isObservedLeaveType,
  normalizeCancellationReason,
  noticeShortfall,
  ofPerson,
  recordingInputKey,
  recordingNoticeWarning,
  recordingRights,
} from '@/server/domain/team-recording';

describe('Types constatés', () => {
  it('reconnaît maladie et formation sans solde', () => {
    expect(isObservedLeaveType({ code: 'MAL', requiresBalance: false })).toBe(true);
    expect(isObservedLeaveType({ code: 'FORM', requiresBalance: false })).toBe(true);
    expect(isObservedLeaveType({ code: 'MAL', requiresBalance: true })).toBe(false);
    expect(isObservedLeaveType({ code: 'CP', requiresBalance: false })).toBe(false);
  });
});

describe('Droits de saisie', () => {
  it('n accorde rien sans permission', () => {
    const rights = recordingRights(null);
    expect(rights).toEqual({ canRecord: false, canRecordDebiting: false, wholeOrganization: false });
    expect(recordingRights(new Set()).canRecord).toBe(false);
  });

  it('distingue saisie simple et saisie débitante', () => {
    const recordOnly = recordingRights(new Set(['request.record.team']));
    expect(recordOnly.canRecord).toBe(true);
    expect(recordOnly.canRecordDebiting).toBe(false);
    expect(recordOnly.wholeOrganization).toBe(false);

    const approver = recordingRights(new Set(['request.record.team', 'request.approve.team']));
    expect(approver.canRecordDebiting).toBe(true);
    expect(approver.wholeOrganization).toBe(false);

    const admin = recordingRights(new Set(['request.record.team', 'request.approve.any']));
    expect(admin.canRecordDebiting).toBe(true);
    expect(admin.wholeOrganization).toBe(true);
  });

  it('réserve les types débitants au droit de pré-validation, garde les autres ouverts', () => {
    const recordOnly = recordingRights(new Set(['request.record.team']));
    expect(canRecordLeaveType(recordOnly, { requiresBalance: true })).toBe(false);
    expect(canRecordLeaveType(recordOnly, { requiresBalance: false })).toBe(true);

    const approver = recordingRights(new Set(['request.record.team', 'request.approve.team']));
    expect(canRecordLeaveType(approver, { requiresBalance: true })).toBe(true);

    const denied = recordingRights(new Set(['request.approve.team']));
    expect(canRecordLeaveType(denied, { requiresBalance: false })).toBe(false);
  });

  it('expose un message explicite pour le refus', () => {
    expect(APPROVAL_RIGHT_REQUIRED_MESSAGE).toContain('pré-valider');
  });
});

describe('Complément du nom', () => {
  it('élide devant une voyelle ou un h muet', () => {
    expect(ofPerson('Hugo')).toBe('d’Hugo');
    expect(ofPerson('Élodie')).toBe('d’Élodie');
    expect(ofPerson('Yves')).toBe('d’Yves');
    expect(ofPerson(' Ana ')).toBe('d’Ana');
  });
  it('emploie « de » devant une consonne', () => {
    expect(ofPerson('Marie')).toBe('de Marie');
    expect(ofPerson('Sophie')).toBe('de Sophie');
  });
});

describe('Prévenance', () => {
  it('ne signale rien sans minimum', () => {
    expect(noticeShortfall('2026-10-22', '2026-10-25', null)).toBeNull();
    expect(noticeShortfall('2026-10-22', '2026-10-25', 0)).toBeNull();
  });
  it('mesure l écart entre aujourd hui et le début', () => {
    expect(noticeShortfall('2026-10-22', '2026-10-25', 5)).toEqual({ required: 5, given: 3 });
    expect(noticeShortfall('2026-10-22', '2026-10-30', 5)).toBeNull();
  });
  it('rédige un avertissement adapté au délai', () => {
    expect(recordingNoticeWarning({ required: 5, given: -1 })).toContain('déjà passée');
    expect(recordingNoticeWarning({ required: 5, given: 0 })).toContain('commence aujourd’hui');
    expect(recordingNoticeWarning({ required: 5, given: 1 })).toContain('dans 1 jour');
    expect(recordingNoticeWarning({ required: 5, given: 3 })).toContain('dans 3 jours');
  });
});

describe('Seuil de pré-validation supplémentaire', () => {
  it('ne s applique pas sans seuil ou sous le seuil', () => {
    expect(extraApprovalOutcome({ thresholdDays: null, blockDays: 5, canApproveAny: false })).toBe('none');
    expect(extraApprovalOutcome({ thresholdDays: 3, blockDays: 3, canApproveAny: false })).toBe('none');
  });
  it('refuse sans droit global, contourne avec avertissement sinon', () => {
    expect(extraApprovalOutcome({ thresholdDays: 1, blockDays: 2, canApproveAny: false })).toBe('refused');
    expect(extraApprovalOutcome({ thresholdDays: 1, blockDays: 2, canApproveAny: true })).toBe('bypassed');
  });
  it('rédige le refus avec le nom de la personne', () => {
    expect(extraApprovalRefusal(2, 'Marie')).toContain('proposez à Marie');
  });
});

describe('Durée maximale', () => {
  it('distingue le dépassement simple du bloc accolé', () => {
    expect(consecutiveLimitMessage(5, 6, 6)).toContain('maximum autorisé');
    expect(consecutiveLimitMessage(5, 6, 6)).not.toContain('absences accolées');
    expect(consecutiveLimitMessage(5, 4, 6)).toContain('absences accolées déjà posées');
  });
});

describe('Évaluation de politique', () => {
  const base = {
    observed: false,
    today: '2026-10-22',
    startDate: '2026-10-25',
    chargedDays: 2,
    blockDays: 2,
    minimumNoticeDays: null,
    maximumConsecutiveDays: null,
    extraApprovalThresholdDays: null,
    coverageBlockMessages: [],
    canApproveAny: false,
    subjectName: 'Marie',
  };

  it('laisse passer un type constaté sans aucune règle', () => {
    expect(assessRecordingPolicy({ ...base, observed: true, maximumConsecutiveDays: 1, coverageBlockMessages: ['bloque'] })).toEqual({
      warnings: [],
      blockers: [],
      noticeWaived: null,
      extraApproval: 'none',
    });
  });

  it('avertit sur la prévenance sans bloquer', () => {
    const result = assessRecordingPolicy({ ...base, minimumNoticeDays: 5 });
    expect(result.warnings).toHaveLength(1);
    expect(result.blockers).toHaveLength(0);
    expect(result.noticeWaived).toEqual({ required: 5, given: 3 });
  });

  it('bloque sur la durée maximale et la couverture', () => {
    const result = assessRecordingPolicy({ ...base, maximumConsecutiveDays: 1, coverageBlockMessages: ['il manque du monde'] });
    expect(result.blockers.map((blocker) => blocker.code)).toEqual(['too_long', 'coverage_blocked']);
    expect(result.blockers[1].message).toBe('il manque du monde');
  });

  it('refuse ou contourne le seuil de pré-validation supplémentaire', () => {
    const refused = assessRecordingPolicy({ ...base, extraApprovalThresholdDays: 1 });
    expect(refused.extraApproval).toBe('refused');
    expect(refused.blockers[0].code).toBe('extra_approval_required');

    const bypassed = assessRecordingPolicy({ ...base, extraApprovalThresholdDays: 1, canApproveAny: true });
    expect(bypassed.extraApproval).toBe('bypassed');
    expect(bypassed.blockers).toHaveLength(0);
    expect(bypassed.warnings.join(' ')).toContain('pré-validation supplémentaire');
  });
});

describe('Empreinte de saisie', () => {
  it('joint tous les champs dans l ordre', () => {
    expect(
      recordingInputKey({ targetUserId: 'u1', leaveTypeId: 't1', startDate: '2026-10-25', endDate: '2026-10-26', startPart: 'FULL', endPart: 'MORNING' }),
    ).toBe('u1|t1|2026-10-25|2026-10-26|FULL|MORNING');
  });
});

describe('Motif d annulation', () => {
  it('exige un motif non vide', () => {
    expect(normalizeCancellationReason('   ')).toEqual({ ok: false, message: expect.stringContaining('motif') });
    expect(normalizeCancellationReason(null).ok).toBe(false);
  });
  it('nettoie et accepte un motif valide', () => {
    expect(normalizeCancellationReason('  Mauvaise saisie  ')).toEqual({ ok: true, reason: 'Mauvaise saisie' });
  });
  it('refuse un motif trop long', () => {
    const result = normalizeCancellationReason('x'.repeat(2001));
    expect(result).toEqual({ ok: false, message: expect.stringContaining('2 000') });
  });
});

describe('Destinataires d une saisie directe', () => {
  it('informe le N+1 et les responsables d équipe', () => {
    expect(
      directLeaveAudience({ requesterId: 'me', activeManagerId: 'n1', teamManagerIds: ['tm1', 'tm2'], administratorIds: ['adm'] }),
    ).toEqual({ userIds: ['n1', 'tm1', 'tm2'], administratorsInformed: false });
  });
  it('informe les administrateurs sans N+1, jamais le titulaire', () => {
    expect(
      directLeaveAudience({ requesterId: 'me', activeManagerId: null, teamManagerIds: ['me'], administratorIds: ['adm', 'me'] }),
    ).toEqual({ userIds: ['adm'], administratorsInformed: true });
  });
  it('ignore un N+1 confondu avec le titulaire', () => {
    expect(
      directLeaveAudience({ requesterId: 'me', activeManagerId: 'me', teamManagerIds: [], administratorIds: ['adm'] }),
    ).toEqual({ userIds: ['adm'], administratorsInformed: true });
  });
});
