// Présentation pure : ne remplace jamais le filtrage des personnes par les ACL.
export interface CalendarGroupMember {
  id: string;
  name: string;
  primaryTeamId: string | null;
  memberships: readonly {
    teamId: string;
    startDate: string | null;
    endDate: string | null;
  }[];
}

export interface CalendarMemberGroup<T> {
  id: string;
  name: string;
  members: T[];
}

/**
 * Une ligne par personne : équipe principale visible, sinon premier
 * rattachement visible sur la période. Les appartenances secondaires ne
 * multiplient ni les lignes ni les compteurs du calendrier global.
 */
export function groupCalendarMembers<T extends CalendarGroupMember>(
  members: readonly T[],
  teams: readonly { id: string; name: string }[],
  period: { start: string; end: string },
): CalendarMemberGroup<T>[] {
  const sortedTeams = [...teams].sort((a, b) => a.name.localeCompare(b.name, 'fr') || a.id.localeCompare(b.id));
  const groups = new Map<string, CalendarMemberGroup<T>>(
    sortedTeams.map((team) => [team.id, { ...team, members: [] }]),
  );
  const other: CalendarMemberGroup<T> = { id: 'sans-equipe-principale', name: 'Sans équipe principale', members: [] };
  const seen = new Set<string>();
  for (const member of members) {
    if (seen.has(member.id)) continue;
    seen.add(member.id);
    const primary = member.primaryTeamId ? groups.get(member.primaryTeamId) : undefined;
    const secondary = primary ? undefined : sortedTeams.find((team) =>
      member.memberships.some((membership) =>
        membership.teamId === team.id
        && (!membership.startDate || membership.startDate <= period.end)
        && (!membership.endDate || membership.endDate >= period.start),
      ),
    );
    const group = primary ?? (secondary ? groups.get(secondary.id)! : other);
    group.members.push(member);
  }
  return [...groups.values(), other]
    .filter((group) => group.members.length > 0)
    .map((group) => ({
      ...group,
      members: group.members.sort((a, b) => a.name.localeCompare(b.name, 'fr') || a.id.localeCompare(b.id)),
    }));
}

export interface CalendarTeamPlacement<T> {
  member: T;
  /** Placée par un rattachement secondaire actif sur la période. */
  secondary: boolean;
  /** Autres groupes affichés où la même personne apparaît aussi. */
  alsoIn: string[];
}

export interface CalendarTeamGroup<T> {
  id: string;
  name: string;
  placements: CalendarTeamPlacement<T>[];
}

/** Groupe de repli : il ne contient que des personnes sans équipe affichée. */
export const CALENDAR_UNGROUPED = { id: 'sans-equipe', name: 'Sans équipe affichée' } as const;

function membershipActiveOn(
  membership: CalendarGroupMember['memberships'][number],
  period: { start: string; end: string },
): boolean {
  return (!membership.startDate || membership.startDate <= period.end)
    && (!membership.endDate || membership.endDate >= period.start);
}

/**
 * Vues « Toutes les équipes » et « Mes équipes » : une personne apparaît dans
 * le groupe de CHAQUE équipe affichée à laquelle elle appartient sur la
 * période (équipe principale ou rattachement secondaire actif), avec la
 * mention des autres groupes. Les compteurs restent donc ceux de chaque
 * équipe, identiques au calendrier de l'équipe seule.
 */
export function groupCalendarMembersByTeams<T extends CalendarGroupMember>(
  members: readonly T[],
  teams: readonly { id: string; name: string }[],
  period: { start: string; end: string },
): CalendarTeamGroup<T>[] {
  const sortedTeams = [...teams].sort((a, b) => a.name.localeCompare(b.name, 'fr') || a.id.localeCompare(b.id));
  const teamIds = new Set(sortedTeams.map((team) => team.id));
  const teamName = new Map(sortedTeams.map((team) => [team.id, team.name]));
  const placementsByTeam = new Map<string, { member: T; secondary: boolean }[]>(
    sortedTeams.map((team) => [team.id, []]),
  );
  const ungrouped: T[] = [];
  const teamsByMember = new Map<string, string[]>();
  for (const member of members) {
    if (teamsByMember.has(member.id)) continue;
    const memberTeams: string[] = [];
    if (member.primaryTeamId && teamIds.has(member.primaryTeamId)) {
      placementsByTeam.get(member.primaryTeamId)!.push({ member, secondary: false });
      memberTeams.push(member.primaryTeamId);
    }
    for (const team of sortedTeams) {
      if (memberTeams.includes(team.id)) continue;
      if (member.memberships.some((membership) => membership.teamId === team.id && membershipActiveOn(membership, period))) {
        placementsByTeam.get(team.id)!.push({ member, secondary: true });
        memberTeams.push(team.id);
      }
    }
    if (memberTeams.length === 0) ungrouped.push(member);
    teamsByMember.set(member.id, memberTeams);
  }
  const byName = (a: T, b: T) => a.name.localeCompare(b.name, 'fr') || a.id.localeCompare(b.id);
  const groups: CalendarTeamGroup<T>[] = sortedTeams.map((team) => ({
    id: team.id,
    name: team.name,
    placements: placementsByTeam.get(team.id)!
      .sort((a, b) => byName(a.member, b.member))
      .map(({ member, secondary }) => ({
        member,
        secondary,
        alsoIn: teamsByMember.get(member.id)!.filter((id) => id !== team.id).map((id) => teamName.get(id)!),
      })),
  }));
  if (ungrouped.length > 0) {
    groups.push({
      ...CALENDAR_UNGROUPED,
      placements: ungrouped.sort(byName).map((member) => ({ member, secondary: false, alsoIn: [] })),
    });
  }
  return groups.filter((group) => group.placements.length > 0);
}
