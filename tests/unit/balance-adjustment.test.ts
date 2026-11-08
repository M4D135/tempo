import { describe, expect, it } from 'vitest';
import {
  BalanceAdjustmentError,
  sameBalanceAdjustmentPayload,
  validateBalanceAdjustmentDecision,
  validateBalanceAdjustmentDraft,
} from '@/server/domain/balance-adjustment';
import { balanceAdjustmentInboxWhere } from '@/server/services/balance-adjustments';

const validDraft = {
  leaveTypeId: 'cp',
  effectiveDate: '2026-07-29',
  quantity: 1.5,
  reason: 'Journée acquise manquante',
  clientRequestId: 'a3da466c-c0fb-4e67-bfe6-2e5253359182',
};

describe("demandes d'ajustement de solde", () => {
  it('normalise une demande signée à la demi-journée', () => {
    expect(validateBalanceAdjustmentDraft({
      ...validDraft,
      quantity: -0.5,
      reason: '  Déduction comptée deux fois  ',
    })).toMatchObject({
      quantity: -0.5,
      reason: 'Déduction comptée deux fois',
    });
  });

  it.each([0, Number.NaN, Number.POSITIVE_INFINITY, 0.25])(
    'refuse une quantité invalide (%s)',
    (quantity) => {
      expect(() => validateBalanceAdjustmentDraft({
        ...validDraft,
        quantity,
      })).toThrow(BalanceAdjustmentError);
    },
  );

  it('refuse un motif vide, trop long ou un identifiant non idempotent', () => {
    expect(() => validateBalanceAdjustmentDraft({
      ...validDraft,
      reason: '  ',
    })).toThrow(/Expliquez/);
    expect(() => validateBalanceAdjustmentDraft({
      ...validDraft,
      reason: 'a'.repeat(501),
    })).toThrow(/500/);
    expect(() => validateBalanceAdjustmentDraft({
      ...validDraft,
      clientRequestId: 'double-clic',
    })).toThrow(/Identifiant/);
  });

  it('exige un commentaire pour refuser, mais pas pour approuver', () => {
    expect(validateBalanceAdjustmentDecision({
      status: 'PENDING',
      decision: 'approve',
    })).toBeNull();
    expect(() => validateBalanceAdjustmentDecision({
      status: 'PENDING',
      decision: 'reject',
    })).toThrow(/pourquoi/);
    expect(validateBalanceAdjustmentDecision({
      status: 'PENDING',
      decision: 'reject',
      comment: '  Justificatif incomplet  ',
    })).toBe('Justificatif incomplet');
  });

  it('interdit toute seconde décision', () => {
    for (const status of ['APPROVED', 'REJECTED'] as const) {
      expect(() => validateBalanceAdjustmentDecision({
        status,
        decision: 'approve',
      })).toThrow(/déjà été traitée/);
    }
  });

  it("compare strictement le contenu lors d'un rejeu idempotent", () => {
    const existing = {
      leaveTypeId: validDraft.leaveTypeId,
      effectiveDate: validDraft.effectiveDate,
      quantity: '1.50',
      reason: validDraft.reason,
    };
    expect(sameBalanceAdjustmentPayload(existing, validDraft)).toBe(true);
    expect(sameBalanceAdjustmentPayload(existing, {
      ...validDraft,
      quantity: 2,
    })).toBe(false);
  });

  it("borne la boîte d'approbation au tenant, au manager assigné et exclut soi-même", () => {
    expect(balanceAdjustmentInboxWhere({
      id: 'manager-1',
      organizationId: 'org-1',
    })).toEqual({
      organizationId: 'org-1',
      approverUserId: 'manager-1',
      requesterId: { not: 'manager-1' },
      status: 'PENDING',
    });
  });
});
