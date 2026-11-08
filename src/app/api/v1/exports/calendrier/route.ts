import { requireFeatureEnabled } from '@/server/services/feature-configuration';
// Export ICS du calendrier (téléchargement ponctuel authentifié) :
// absences approuvées, titres respectueux de la confidentialité.
// Périmètre par rôle délégué à buildLeaveRequestWhere (partagé avec le flux
// d'abonnement par token). Gère les demi-journées (matin/après-midi).
// Les anniversaires restent volontairement hors des exports externes : le
// consentement du profil couvre uniquement le calendrier d'équipe interne.

import { db } from '@/server/db';
import { requireUser } from '@/server/auth';
import { handleApi } from '@/server/api';
import { audit } from '@/server/services/audit';
import {
  buildLeaveRequestWhere,
  scopeForCalendarPermissions,
} from '@/lib/calendar-scope';
import { buildIcsCalendar, type IcsEvent } from '@/lib/ics';
import { getEffectivePermissions } from '@/server/acl/engine';
import { addDays, todayISO } from '@/lib/dates';
import { listActiveTeamIdsForUserPeriod } from '@/server/services/team-scope';
import { listVisibleTeamEventOccurrencesForScope } from '@/server/services/team-events';

export const GET = handleApi(async () => {
  const user = await requireUser();
  await requireFeatureEnabled(db, user.organizationId, 'exports');

  const permissions = await getEffectivePermissions(user.id);
  const scope = scopeForCalendarPermissions(permissions);
  const period = {
    start: addDays(todayISO(user.timezone), -60),
    end: '2100-12-31',
  };
  const teamIds = scope === 'TEAM'
    ? await listActiveTeamIdsForUserPeriod({
        organizationId: user.organizationId,
        userId: user.id,
        period,
      })
    : [];
  const where = buildLeaveRequestWhere(user, scope, { period, teamIds });

  const requests = await db.leaveRequest.findMany({
    where,
    select: {
      id: true,
      startDate: true,
      endDate: true,
      startPart: true,
      endPart: true,
      user: { select: { firstName: true, lastName: true } },
      leaveType: { select: { label: true, privacyLevel: true } },
    },
    orderBy: { startDate: 'asc' },
    take: 2000,
  });

  const absenceEvents: IcsEvent[] = requests.map((r) => {
    const name = `${r.user.firstName} ${r.user.lastName}`;
    // Le type n'est visible que s'il est public — jamais le motif.
    const label = r.leaveType.privacyLevel === 'PUBLIC' ? r.leaveType.label : 'Absent';
    return {
      uid: `tempo-${r.id}@tempo.estrasse.fr`,
      startDate: r.startDate,
      endDate: r.endDate,
      startPart: r.startPart,
      endPart: r.endPart,
      summary: `${name} — ${label}`,
    };
  });
  const visibleTeamEvents = await listVisibleTeamEventOccurrencesForScope(
    user,
    { ...period, scope },
  );
  const teamEventOccurrences: IcsEvent[] = visibleTeamEvents
    .slice(0, 2_000)
    .map(({ event, occurrence }) => ({
      uid: `tempo-team-event-${event.id}-${occurrence.startDate}@tempo.estrasse.fr`,
      startDate: occurrence.startDate,
      endDate: occurrence.endDate,
      startPart: occurrence.startPart,
      endPart: occurrence.endPart,
      // La description n'est jamais exportée : seul le titre collectif l'est.
      summary: `Équipe — ${event.title}`,
    }));
  const events = [...absenceEvents, ...teamEventOccurrences];

  await audit({
    organizationId: user.organizationId,
    actorId: user.id,
    action: 'export.calendar_ics',
    subjectType: 'export',
    data: {
      count: events.length,
      absenceCount: absenceEvents.length,
      teamEventCount: teamEventOccurrences.length,
      scope,
    },
  });

  const ics = buildIcsCalendar(events, 'Tempo — équipe et absences') + '\r\n';

  return new Response(ics, {
    headers: {
      'Content-Type': 'text/calendar; charset=utf-8',
      'Content-Disposition': 'attachment; filename="tempo-calendrier.ics"',
      'Cache-Control': 'no-store',
    },
  });
});
