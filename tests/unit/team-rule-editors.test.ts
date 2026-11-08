import { describe, expect, it } from 'vitest';
import { buildTeamRuleEditorAssignments } from '@/server/domain/team-rule-editors';

describe('responsables de continuité d’une équipe', () => {
  it('construit un référent et un suppléant avec des rôles explicites', () => {
    expect(buildTeamRuleEditorAssignments({
      ownerId: 'nicolas',
      deputyId: 'damien',
    })).toEqual({
      ok: true,
      assignments: [
        { userId: 'nicolas', role: 'OWNER' },
        { userId: 'damien', role: 'DEPUTY' },
      ],
    });
  });

  it('autorise une configuration partielle ou vide', () => {
    expect(buildTeamRuleEditorAssignments({
      ownerId: 'nicolas',
    })).toEqual({
      ok: true,
      assignments: [{ userId: 'nicolas', role: 'OWNER' }],
    });
    expect(buildTeamRuleEditorAssignments({})).toEqual({
      ok: true,
      assignments: [],
    });
  });

  it('normalise les champs vides avant la sauvegarde', () => {
    expect(buildTeamRuleEditorAssignments({
      ownerId: '  nicolas  ',
      deputyId: '   ',
    })).toEqual({
      ok: true,
      assignments: [{ userId: 'nicolas', role: 'OWNER' }],
    });
  });

  it('interdit de cumuler les deux responsabilités sur la même personne', () => {
    expect(buildTeamRuleEditorAssignments({
      ownerId: 'nicolas',
      deputyId: 'nicolas',
    })).toEqual({
      ok: false,
      error: 'Le référent et le suppléant de continuité doivent être deux personnes différentes.',
    });
  });
});
