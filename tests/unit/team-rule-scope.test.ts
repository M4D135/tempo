import { describe, expect, it } from 'vitest';
import { canManageAssignedTeamRule } from '@/server/domain/team-rule-scope';

describe('portée des règles de continuité', () => {
  it('autorise le responsable principal de l’équipe', () => {
    expect(canManageAssignedTeamRule({
      actorId: 'manager',
      managerId: 'manager',
      editorUserIds: [],
    })).toBe(true);
  });

  it('autorise un suppléant explicitement assigné', () => {
    expect(canManageAssignedTeamRule({
      actorId: 'deputy',
      managerId: 'manager',
      editorUserIds: ['deputy'],
    })).toBe(true);
  });

  it('refuse un manager non assigné à cette équipe', () => {
    expect(canManageAssignedTeamRule({
      actorId: 'other-manager',
      managerId: 'manager',
      editorUserIds: ['deputy'],
    })).toBe(false);
  });
});
