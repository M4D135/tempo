/**
 * Décisions pures d'accès au calendrier.
 *
 * Les valeurs venant de l'URL, des cookies et du profil sont toutes considérées
 * comme non fiables. Cette fonction ne retourne qu'un identifiant présent dans
 * la liste déjà bornée par le serveur, ou `null` lorsque l'accès global autorise
 * explicitement la vue « Toutes », ou lorsque « Mes équipes » regroupe les
 * seules équipes autorisées.
 */

export type CalendarPageAccess = 'ALL' | 'TEAM' | 'NONE';
export type CalendarAbsencePrivacyLevel = 'PUBLIC' | 'MASKED' | 'SENSITIVE';

export function calendarPageAccess(
  canViewAll: boolean,
  canViewTeam: boolean,
): CalendarPageAccess {
  if (canViewAll) return 'ALL';
  if (canViewTeam) return 'TEAM';
  return 'NONE';
}

/**
 * La visibilité des équipes n'accorde jamais, à elle seule, l'accès au type
 * d'une absence masquée ou sensible. Ce détail reste régi par les permissions
 * sur les demandes, ou visible par la personne concernée.
 */
export function canRevealCalendarAbsenceType(input: {
  privacyLevel: CalendarAbsencePrivacyLevel;
  isOwnAbsence: boolean;
  canViewPrivateAbsenceTypes: boolean;
}): boolean {
  return input.privacyLevel === 'PUBLIC'
    || input.isOwnAbsence
    || input.canViewPrivateAbsenceTypes;
}

/**
 * « Mes équipes » : une personne qui n'a que calendar.view.team mais suit
 * plusieurs équipes (responsable, suppléant, membre) les affiche toutes,
 * regroupées. La liste reste celle des équipes autorisées par le serveur.
 */
export const CALENDAR_MY_TEAMS = 'mes-equipes';

export function canUseMyTeams(
  access: Exclude<CalendarPageAccess, 'NONE'>,
  allowedTeamIds: readonly string[],
): boolean {
  return access === 'TEAM' && allowedTeamIds.length >= 2;
}

interface ResolveCalendarTeamInput {
  access: Exclude<CalendarPageAccess, 'NONE'>;
  allowedTeamIds: readonly string[];
  requestedTeam?: string;
  accountTeamId?: string | null;
  savedTeam?: string | null;
  primaryTeamId?: string | null;
  /** Accepte « mes-equipes » : réservé au calendrier applicatif et à ses préférences. */
  allowMyTeams?: boolean;
}

interface CalendarTeamSelection {
  teamId: string | null;
  /** Vue groupée des équipes autorisées (accès équipe) ; `teamId` vaut alors null. */
  myTeams: boolean;
  rejectedRequestedTeam: boolean;
  invalidAccountPreference: boolean;
  invalidSavedPreference: boolean;
}

const INVALID = Symbol('invalid-calendar-team');
const MY_TEAMS = Symbol('my-calendar-teams');
type Candidate = string | null | typeof INVALID | typeof MY_TEAMS;

function resolveCandidate(
  value: string | null | undefined,
  access: Exclude<CalendarPageAccess, 'NONE'>,
  allowed: ReadonlySet<string>,
  myTeamsAllowed: boolean,
): Candidate {
  if (!value) return INVALID;
  if (value === 'toutes') return access === 'ALL' ? null : INVALID;
  if (value === CALENDAR_MY_TEAMS) return myTeamsAllowed ? MY_TEAMS : INVALID;
  return allowed.has(value) ? value : INVALID;
}

function selected(candidate: string | null | typeof MY_TEAMS): Pick<CalendarTeamSelection, 'teamId' | 'myTeams'> {
  return candidate === MY_TEAMS
    ? { teamId: null, myTeams: true }
    : { teamId: candidate, myTeams: false };
}

export function resolveCalendarTeam(
  input: ResolveCalendarTeamInput,
): CalendarTeamSelection {
  const allowed = new Set(input.allowedTeamIds);
  const myTeamsAllowed = !!input.allowMyTeams && canUseMyTeams(input.access, input.allowedTeamIds);
  const savedIsKnownChoice = input.savedTeam === 'toutes'
    || (myTeamsAllowed && input.savedTeam === CALENDAR_MY_TEAMS);
  const requested = resolveCandidate(input.requestedTeam, input.access, allowed, myTeamsAllowed);
  if (requested !== INVALID) {
    return {
      ...selected(requested),
      rejectedRequestedTeam: false,
      invalidAccountPreference: !!input.accountTeamId && !allowed.has(input.accountTeamId),
      invalidSavedPreference: !!input.savedTeam
        && !savedIsKnownChoice
        && !allowed.has(input.savedTeam),
    };
  }

  // Le profil ne mémorise qu'un identifiant d'équipe : « toutes » et
  // « mes-equipes » vivent dans la préférence enregistrée.
  const account = resolveCandidate(input.accountTeamId, input.access, allowed, false);
  if (account !== INVALID) {
    return {
      ...selected(account),
      rejectedRequestedTeam: input.requestedTeam !== undefined,
      invalidAccountPreference: false,
      invalidSavedPreference: !!input.savedTeam
        && !savedIsKnownChoice
        && !allowed.has(input.savedTeam),
    };
  }

  const saved = resolveCandidate(input.savedTeam, input.access, allowed, myTeamsAllowed);
  if (saved !== INVALID) {
    return {
      ...selected(saved),
      rejectedRequestedTeam: input.requestedTeam !== undefined,
      invalidAccountPreference: !!input.accountTeamId,
      invalidSavedPreference: false,
    };
  }

  if (input.primaryTeamId && allowed.has(input.primaryTeamId)) {
    return {
      teamId: input.primaryTeamId,
      myTeams: false,
      rejectedRequestedTeam: input.requestedTeam !== undefined,
      invalidAccountPreference: !!input.accountTeamId,
      invalidSavedPreference: !!input.savedTeam,
    };
  }

  return {
    // Pour TEAM, `null` signifie strictement « moi seul » lorsqu'aucune équipe
    // n'est liée. Seul ALL peut interpréter `null` comme toute l'organisation.
    teamId: input.allowedTeamIds[0] ?? null,
    myTeams: false,
    rejectedRequestedTeam: input.requestedTeam !== undefined,
    invalidAccountPreference: !!input.accountTeamId,
    invalidSavedPreference: !!input.savedTeam,
  };
}
