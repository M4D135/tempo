export type TeamRuleEditorAssignment = {
  userId: string;
  role: 'OWNER' | 'DEPUTY';
};

export type TeamRuleEditorSelection = {
  ownerId?: string | null;
  deputyId?: string | null;
};

export function buildTeamRuleEditorAssignments(
  selection: TeamRuleEditorSelection,
):
  | { ok: true; assignments: TeamRuleEditorAssignment[] }
  | { ok: false; error: string } {
  const ownerId = selection.ownerId?.trim() || null;
  const deputyId = selection.deputyId?.trim() || null;

  if (ownerId && deputyId && ownerId === deputyId) {
    return {
      ok: false,
      error: 'Le référent et le suppléant de continuité doivent être deux personnes différentes.',
    };
  }

  return {
    ok: true,
    assignments: [
      ...(ownerId ? [{ userId: ownerId, role: 'OWNER' as const }] : []),
      ...(deputyId ? [{ userId: deputyId, role: 'DEPUTY' as const }] : []),
    ],
  };
}
