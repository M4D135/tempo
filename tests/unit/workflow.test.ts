import { describe, expect, it } from 'vitest';
import { buildApprovalChain, WorkflowError, type ApproverCandidate } from '@/server/domain/workflow';

function users(list: ApproverCandidate[]): Map<string, ApproverCandidate> {
  return new Map(list.map((u) => [u.id, u]));
}

const base = {
  delegations: [] as Array<{ delegatorId: string; delegateId: string }>,
  chargedDays: 2,
  extraApprovalThresholdDays: null as number | null,
};

describe('chaîne d’approbation', () => {
  it('manager direct comme premier approbateur', () => {
    const chain = buildApprovalChain({
      ...base,
      requesterId: 'emp',
      users: users([
        { id: 'emp', managerId: 'mgr', role: 'EMPLOYEE', status: 'ACTIVE' },
        { id: 'mgr', managerId: 'dir', role: 'MANAGER', status: 'ACTIVE' },
        { id: 'adm', managerId: null, role: 'ADMIN', status: 'ACTIVE' },
      ]),
      adminIds: ['adm'],
    });
    expect(chain).toEqual([{ sequence: 1, approverUserId: 'mgr', delegatedFromUserId: null }]);
  });

  it('sans manager : bascule vers un admin', () => {
    const chain = buildApprovalChain({
      ...base,
      requesterId: 'emp',
      users: users([
        { id: 'emp', managerId: null, role: 'EMPLOYEE', status: 'ACTIVE' },
        { id: 'adm', managerId: null, role: 'ADMIN', status: 'ACTIVE' },
      ]),
      adminIds: ['adm'],
    });
    expect(chain[0].approverUserId).toBe('adm');
  });

  it('un manager ne s’auto-approuve jamais (scénario 12)', () => {
    const chain = buildApprovalChain({
      ...base,
      requesterId: 'mgr',
      users: users([
        { id: 'mgr', managerId: 'dir', role: 'MANAGER', status: 'ACTIVE' },
        { id: 'dir', managerId: null, role: 'MANAGER', status: 'ACTIVE' },
        { id: 'adm', managerId: null, role: 'ADMIN', status: 'ACTIVE' },
      ]),
      adminIds: ['adm'],
    });
    expect(chain[0].approverUserId).toBe('dir');
  });

  it('manager dont le manager est lui-même : admin en secours', () => {
    const chain = buildApprovalChain({
      ...base,
      requesterId: 'mgr',
      users: users([
        { id: 'mgr', managerId: 'mgr', role: 'MANAGER', status: 'ACTIVE' },
        { id: 'adm', managerId: null, role: 'ADMIN', status: 'ACTIVE' },
      ]),
      adminIds: ['adm'],
    });
    expect(chain[0].approverUserId).toBe('adm');
  });

  it('manager désactivé ignoré', () => {
    const chain = buildApprovalChain({
      ...base,
      requesterId: 'emp',
      users: users([
        { id: 'emp', managerId: 'mgr', role: 'EMPLOYEE', status: 'ACTIVE' },
        { id: 'mgr', managerId: null, role: 'MANAGER', status: 'DISABLED' },
        { id: 'adm', managerId: null, role: 'ADMIN', status: 'ACTIVE' },
      ]),
      adminIds: ['adm'],
    });
    expect(chain[0].approverUserId).toBe('adm');
  });

  it('délégation appliquée et tracée (scénario 13)', () => {
    const chain = buildApprovalChain({
      ...base,
      requesterId: 'emp',
      users: users([
        { id: 'emp', managerId: 'mgr', role: 'EMPLOYEE', status: 'ACTIVE' },
        { id: 'mgr', managerId: null, role: 'MANAGER', status: 'ACTIVE' },
        { id: 'del', managerId: null, role: 'MANAGER', status: 'ACTIVE' },
      ]),
      adminIds: [],
      delegations: [{ delegatorId: 'mgr', delegateId: 'del' }],
    });
    expect(chain[0].approverUserId).toBe('del');
    expect(chain[0].delegatedFromUserId).toBe('mgr');
  });

  it('délégation vers le demandeur ignorée', () => {
    const chain = buildApprovalChain({
      ...base,
      requesterId: 'emp',
      users: users([
        { id: 'emp', managerId: 'mgr', role: 'EMPLOYEE', status: 'ACTIVE' },
        { id: 'mgr', managerId: null, role: 'MANAGER', status: 'ACTIVE' },
      ]),
      adminIds: [],
      delegations: [{ delegatorId: 'mgr', delegateId: 'emp' }],
    });
    expect(chain[0].approverUserId).toBe('mgr');
    expect(chain[0].delegatedFromUserId).toBeNull();
  });

  it('fait valider chaque manager d’équipe active sans doublonner le manager direct', () => {
    const chain = buildApprovalChain({
      ...base,
      requesterId: 'emp',
      teamManagerIds: ['mgr', 'secondary-manager', 'secondary-manager'],
      users: users([
        { id: 'emp', managerId: 'mgr', role: 'EMPLOYEE', status: 'ACTIVE' },
        { id: 'mgr', managerId: null, role: 'MANAGER', status: 'ACTIVE' },
        { id: 'secondary-manager', managerId: null, role: 'MANAGER', status: 'ACTIVE' },
      ]),
      adminIds: [],
    });
    expect(chain.map((step) => step.approverUserId)).toEqual([
      'mgr',
      'secondary-manager',
    ]);
    expect(chain.map((step) => step.sequence)).toEqual([1, 2]);
  });

  it('au-delà du seuil : étape supplémentaire n+2', () => {
    const chain = buildApprovalChain({
      ...base,
      requesterId: 'emp',
      chargedDays: 12,
      extraApprovalThresholdDays: 10,
      users: users([
        { id: 'emp', managerId: 'mgr', role: 'EMPLOYEE', status: 'ACTIVE' },
        { id: 'mgr', managerId: 'dir', role: 'MANAGER', status: 'ACTIVE' },
        { id: 'dir', managerId: null, role: 'MANAGER', status: 'ACTIVE' },
        { id: 'adm', managerId: null, role: 'ADMIN', status: 'ACTIVE' },
      ]),
      adminIds: ['adm'],
    });
    expect(chain.map((s) => s.approverUserId)).toEqual(['mgr', 'dir']);
    expect(chain[1].sequence).toBe(2);
  });

  it('sous le seuil : une seule étape', () => {
    const chain = buildApprovalChain({
      ...base,
      requesterId: 'emp',
      chargedDays: 10,
      extraApprovalThresholdDays: 10,
      users: users([
        { id: 'emp', managerId: 'mgr', role: 'EMPLOYEE', status: 'ACTIVE' },
        { id: 'mgr', managerId: 'dir', role: 'MANAGER', status: 'ACTIVE' },
        { id: 'dir', managerId: null, role: 'MANAGER', status: 'ACTIVE' },
      ]),
      adminIds: [],
    });
    expect(chain).toHaveLength(1);
  });

  it('aucun approbateur : erreur explicite', () => {
    expect(() =>
      buildApprovalChain({
        ...base,
        requesterId: 'solo',
        users: users([{ id: 'solo', managerId: null, role: 'ADMIN', status: 'ACTIVE' }]),
        adminIds: ['solo'],
      }),
    ).toThrow(WorkflowError);
  });
});
