// Index pur des jours fériés visibles dans un calendrier d'équipe.
//
// Un jour férié dépend du calendrier du site de chaque personne. Agréger tous
// les calendriers d'une organisation par simple date rendrait, par exemple, un
// jour local alsacien non travaillé pour une équipe située ailleurs. Ce module
// conserve donc à la fois le repère collectif et l'applicabilité individuelle.

export interface CalendarHolidayMember {
  id: string;
  site: { holidayCalendarId: string | null } | null;
  /** Fenêtre civile pendant laquelle la personne appartient à l'équipe vue. */
  activeStart?: string;
  activeEnd?: string;
}

export interface CalendarHolidayCalendar {
  id: string;
  name: string;
  holidays: Array<{
    date: string;
    name: string;
  }>;
}

export interface CalendarHolidayMarker {
  date: string;
  label: string;
  names: string[];
  calendarNames: string[];
  userIds: string[];
  totalMembers: number;
  appliesToAll: boolean;
}

export interface CalendarHolidayIndex {
  markers: CalendarHolidayMarker[];
  byDate: Map<string, CalendarHolidayMarker>;
  byUserId: Map<string, Map<string, string>>;
}

/**
 * Résout le calendrier de chaque membre puis produit les deux lectures utiles :
 * un repère collectif par date et les fériés réellement applicables par membre.
 * Sans site, le calendrier unique de l'organisation est accepté ; plusieurs
 * calendriers restent volontairement ambigus, comme dans le moteur de congés.
 */
export function buildCalendarHolidayIndex(input: {
  members: readonly CalendarHolidayMember[];
  calendars: readonly CalendarHolidayCalendar[];
}): CalendarHolidayIndex {
  const calendarById = new Map(input.calendars.map((calendar) => [calendar.id, calendar]));
  const soleCalendar = input.calendars.length === 1 ? input.calendars[0] : null;
  const byUserId = new Map<string, Map<string, string>>();
  const membersByCalendarId = new Map<string, CalendarHolidayMember[]>();

  const activeOn = (member: CalendarHolidayMember, date: string) =>
    (!member.activeStart || member.activeStart <= date)
    && (!member.activeEnd || date <= member.activeEnd);

  for (const member of input.members) {
    const calendarId = member.site
      ? member.site.holidayCalendarId
      : soleCalendar?.id ?? null;
    const calendar = calendarId ? calendarById.get(calendarId) : null;
    const holidays = new Map<string, string>();
    if (calendar) {
      for (const holiday of calendar.holidays) {
        if (activeOn(member, holiday.date)) holidays.set(holiday.date, holiday.name);
      }
      const calendarMembers = membersByCalendarId.get(calendar.id) ?? [];
      calendarMembers.push(member);
      membersByCalendarId.set(calendar.id, calendarMembers);
    }
    byUserId.set(member.id, holidays);
  }

  // Une équipe vide garde les repères d'un calendrier non ambigu : cela reste
  // utile quand la période contient seulement des moments collectifs.
  if (input.members.length === 0 && soleCalendar) {
    membersByCalendarId.set(soleCalendar.id, []);
  }

  const draftByDate = new Map<string, {
    names: Set<string>;
    calendarNames: Set<string>;
    userIds: Set<string>;
  }>();
  for (const calendar of input.calendars) {
    const calendarMembers = membersByCalendarId.get(calendar.id);
    if (!calendarMembers) continue;
    for (const holiday of calendar.holidays) {
      const applicableMembers = calendarMembers.filter((member) => activeOn(member, holiday.date));
      if (input.members.length > 0 && applicableMembers.length === 0) continue;
      const draft = draftByDate.get(holiday.date) ?? {
        names: new Set<string>(),
        calendarNames: new Set<string>(),
        userIds: new Set<string>(),
      };
      draft.names.add(holiday.name);
      draft.calendarNames.add(calendar.name);
      for (const member of applicableMembers) draft.userIds.add(member.id);
      draftByDate.set(holiday.date, draft);
    }
  }

  const markers = [...draftByDate.entries()]
    .map(([date, draft]) => {
      const names = [...draft.names].sort((left, right) => left.localeCompare(right, 'fr'));
      const userIds = [...draft.userIds].sort();
      const totalMembers = input.members.filter((member) => activeOn(member, date)).length;
      return {
        date,
        label: names.join(' / '),
        names,
        calendarNames: [...draft.calendarNames]
          .sort((left, right) => left.localeCompare(right, 'fr')),
        userIds,
        totalMembers,
        appliesToAll: totalMembers > 0 && userIds.length === totalMembers,
      } satisfies CalendarHolidayMarker;
    })
    .sort((left, right) => left.date.localeCompare(right.date));

  return {
    markers,
    byDate: new Map(markers.map((marker) => [marker.date, marker])),
    byUserId,
  };
}
