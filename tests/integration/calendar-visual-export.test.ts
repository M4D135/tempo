import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { User } from '@/generated/prisma/client';
import { db } from '@/server/db';
import { generateCalendarVisualSnapshot, recordCalendarVisualDownload } from '@/server/services/calendar-visual-export';
import {
  buildVisualExportQuery,
  parseVisualExportDownload,
  parseVisualExportQuery,
  resolveVisualExportTeam,
  type VisualExportParams,
  type VisualExportSnapshot,
} from '@/server/domain/calendar-visual-export';
import { getFeatureConfiguration, updateFeatureConfiguration } from '@/server/services/feature-configuration';
import { saturdayMarkers } from '../helpers/holiday-years';

const run = `visual-${Date.now()}`;
const period = { start: '2030-06-03', end: '2030-06-04', format: 'pdf' as const, includePending: true };

/** Paramètres construits exactement comme la boîte de dialogue, puis relus comme la route. */
function paramsFromDialog(input: {
  teamId: string | null;
  filters?: { search?: string; pendingOnly?: boolean; team?: string | null };
  includePending?: boolean;
}): VisualExportParams {
  const query = buildVisualExportQuery({
    start: period.start,
    end: period.end,
    team: resolveVisualExportTeam(input.teamId, input.filters),
    includePending: input.includePending ?? true,
    search: input.filters?.search ?? '',
    pendingOnly: input.filters?.pendingOnly === true,
  });
  const parsed = parseVisualExportQuery(query);
  if (!parsed.ok) throw new Error(parsed.message);
  return parsed.params;
}

function people(snapshot: VisualExportSnapshot) {
  return snapshot.groups.flatMap((group) => group.members);
}

describe.skipIf(!process.env.DATABASE_URL)('Export visuel : périmètre et confidentialité', () => {
  let actor: User;
  let member: User;
  let limited: User;
  let employee: User;
  let approver: User;
  let alphaMember: User;
  let org = '';
  let foreignOrg = '';
  let team = '';
  let alphaTeam = '';
  let foreignTeam = '';

  beforeAll(async () => {
    org = (await db.organization.create({ data: { name: run, slug: run } })).id;
    foreignOrg = (await db.organization.create({ data: { name: `${run}-other`, slug: `${run}-other` } })).id;
    team = (await db.team.create({ data: { organizationId: org, name: 'Équipe visible' } })).id;
    alphaTeam = (await db.team.create({ data: { organizationId: org, name: 'Alpha' } })).id;
    foreignTeam = (await db.team.create({ data: { organizationId: foreignOrg, name: 'Équipe étrangère' } })).id;
    actor = await db.user.create({ data: { organizationId: org, email: `${run}-admin@test.local`, firstName: 'Admin', lastName: 'Export', isSuperAdmin: true, primaryTeamId: team } });
    member = await db.user.create({ data: { organizationId: org, email: `${run}-person@test.local`, firstName: 'Élodie', lastName: 'Contrat', primaryTeamId: team, temporaryContract: true } });
    limited = await db.user.create({ data: { organizationId: org, email: `${run}-limited@test.local`, firstName: 'Lecteur', lastName: 'Équipe', primaryTeamId: team } });
    employee = await db.user.create({ data: { organizationId: org, email: `${run}-employee@test.local`, firstName: 'Simple', lastName: 'Collègue', primaryTeamId: team } });
    approver = await db.user.create({ data: { organizationId: org, email: `${run}-approver@test.local`, firstName: 'Responsable', lastName: 'Équipe', primaryTeamId: team } });
    alphaMember = await db.user.create({ data: { organizationId: org, email: `${run}-alpha@test.local`, firstName: 'Bruno', lastName: 'Alpha', primaryTeamId: alphaTeam, temporaryContract: true } });
    const teamRole = await db.aclRole.create({ data: { organizationId: org, name: 'Calendrier équipe', permissions: ['calendar.view.team'] } });
    const employeeRole = await db.aclRole.create({ data: { organizationId: org, name: 'Collaborateur', permissions: ['request.create.self', 'request.view.self', 'calendar.view.team', 'calendar.view.all'] } });
    const approverRole = await db.aclRole.create({ data: { organizationId: org, name: 'Pré-validation équipe', permissions: ['calendar.view.team', 'request.approve.team'] } });
    await db.userAclRole.createMany({ data: [
      { userId: limited.id, roleId: teamRole.id },
      { userId: employee.id, roleId: employeeRole.id },
      { userId: approver.id, roleId: approverRole.id },
    ] });
    await db.holidayCalendar.create({ data: { organizationId: org, name: 'Calendrier test', holidays: { create: saturdayMarkers([2030]) } } });
    const privateType = await db.leaveType.create({ data: { organizationId: org, code: 'MAL', label: 'SECRET_TYPE', privacyLevel: 'SENSITIVE', requiresBalance: false } });
    const publicType = await db.leaveType.create({ data: { organizationId: org, code: 'CP', label: 'Congés payés', color: '#3366cc', privacyLevel: 'PUBLIC', requiresBalance: false } });
    await db.leaveRequest.createMany({ data: [
      { organizationId: org, userId: member.id, leaveTypeId: privateType.id, startDate: period.start, endDate: period.start, startPart: 'MORNING', endPart: 'MORNING', chargedQuantity: 0.5, status: 'APPROVED', privateReason: 'SECRET_REASON', handoverNote: 'SECRET_NOTE' },
      { organizationId: org, userId: member.id, leaveTypeId: publicType.id, startDate: period.end, endDate: period.end, startPart: 'AFTERNOON', endPart: 'AFTERNOON', chargedQuantity: 0.5, status: 'PENDING' },
    ] });
  });

  afterAll(async () => {
    if (!org) return;
    const ids = [org, foreignOrg];
    await db.auditEvent.deleteMany({ where: { organizationId: { in: ids } } });
    await db.leaveRequest.deleteMany({ where: { organizationId: { in: ids } } });
    await db.userAclRole.deleteMany({ where: { user: { organizationId: { in: ids } } } });
    await db.user.updateMany({ where: { organizationId: { in: ids } }, data: { primaryTeamId: null } });
    await db.team.deleteMany({ where: { organizationId: { in: ids } } });
    await db.user.deleteMany({ where: { organizationId: { in: ids } } });
    await db.leaveType.deleteMany({ where: { organizationId: { in: ids } } });
    await db.aclRole.deleteMany({ where: { organizationId: { in: ids } } });
    await db.holidayCalendar.deleteMany({ where: { organizationId: { in: ids } } });
    await db.organization.deleteMany({ where: { id: { in: ids } } });
  });

  it('conserve demi-journées/NV/contrat, masque tout détail privé même à l’administrateur', async () => {
    const snapshot = await generateCalendarVisualSnapshot(actor, { ...period, teamId: 'toutes' });
    const row = people(snapshot).find((person) => person.id === member.id)!;
    expect(row.temporaryContract).toBe(true);
    expect(row.days).toEqual([
      { date: period.start, morning: 'absent', afternoon: 'present' },
      { date: period.end, morning: 'present', afternoon: 'pending:type:CP' },
    ]);
    expect(JSON.stringify(snapshot)).not.toContain('SECRET_');
    // Seuls les types publics réellement imprimés sont décrits, avec leur libellé public.
    expect(snapshot.leaveTypes).toEqual([{ code: 'CP', label: 'Congés payés', color: '#3366cc' }]);
    const withoutPending = await generateCalendarVisualSnapshot(actor, { ...period, teamId: team, includePending: false });
    const person = people(withoutPending).find((candidate) => candidate.id === member.id)!;
    expect(person.days[1].afternoon).toBe('present');
    expect(withoutPending.leaveTypes).toEqual([]);
  });

  it('exporte réellement « Toutes les équipes » quand l’écran les montre (paramètres de l’interface)', async () => {
    // Écran « Toutes » : la page transmet teamId = null (sans filtres) ou team = 'toutes'.
    for (const params of [paramsFromDialog({ teamId: null }), paramsFromDialog({ teamId: null, filters: { team: 'toutes' } })]) {
      const snapshot = await generateCalendarVisualSnapshot(actor, params);
      expect(snapshot.meta.scopeKind).toBe('all');
      expect(snapshot.meta.scopeLabel).toBe('Toutes les équipes');
      expect(snapshot.groups.map((group) => group.name)).toEqual(['Alpha', 'Équipe visible']);
      expect(people(snapshot).map((person) => person.id)).toEqual(expect.arrayContaining([member.id, alphaMember.id, actor.id]));
      expect(snapshot.meta.memberCount).toBe(people(snapshot).length);
    }
    // Un collaborateur avec la vue globale obtient aussi toutes les équipes, pas la sienne seule.
    const global = await generateCalendarVisualSnapshot(employee, paramsFromDialog({ teamId: null }));
    expect(global.meta.scopeKind).toBe('all');
    expect(people(global).map((person) => person.id)).toContain(alphaMember.id);
    // Une équipe explicitement affichée reste une équipe.
    const single = await generateCalendarVisualSnapshot(actor, paramsFromDialog({ teamId: team }));
    expect(single.meta).toMatchObject({ scopeKind: 'team', scopeLabel: 'Équipe visible' });
    expect(people(single).map((person) => person.id)).not.toContain(alphaMember.id);
  });

  it('reprend la recherche et le filtre « demande en attente » de l’écran', async () => {
    const searched = await generateCalendarVisualSnapshot(actor, paramsFromDialog({ teamId: null, filters: { team: 'toutes', search: '  elo ' } }));
    expect(people(searched).map((person) => person.id)).toEqual([member.id]);
    expect(searched.meta.filters).toEqual({ search: 'elo', pendingOnly: false });

    const pendingPeople = await generateCalendarVisualSnapshot(actor, paramsFromDialog({ teamId: null, filters: { team: 'toutes', pendingOnly: true } }));
    expect(people(pendingPeople).map((person) => person.id)).toEqual([member.id]);
    expect(pendingPeople.meta.memberCount).toBe(1);

    // Filtre conservé même quand les attentes sont exclues du rendu.
    const excluded = await generateCalendarVisualSnapshot(actor, paramsFromDialog({ teamId: null, filters: { team: 'toutes', pendingOnly: true }, includePending: false }));
    expect(people(excluded).map((person) => person.id)).toEqual([member.id]);
    expect(people(excluded)[0].days[1].afternoon).toBe('present');
    expect(excluded.meta.provisional).toBe(false);

    const nobody = await generateCalendarVisualSnapshot(actor, paramsFromDialog({ teamId: null, filters: { team: 'toutes', search: 'introuvable' } }));
    expect(nobody.groups).toEqual([]);
    expect(nobody.meta.memberCount).toBe(0);
  });

  it('inclut les demandes en attente par défaut, marque le document provisoire et date son état', async () => {
    const parsed = parseVisualExportQuery(new URLSearchParams({ debut: period.start, fin: period.end, equipe: team }));
    if (!parsed.ok) throw new Error(parsed.message);
    const snapshot = await generateCalendarVisualSnapshot(actor, parsed.params);
    expect(snapshot.meta.includePending).toBe(true);
    expect(snapshot.meta.provisional).toBe(true);
    expect(snapshot.meta.timeZone).toBe('Europe/Paris');
    expect(snapshot.meta.stateLabel).toMatch(/^État au \d{2}\/\d{2}\/\d{4} à \d{1,2} h \d{2}$/);
    expect(people(snapshot).find((person) => person.id === member.id)!.days[1].afternoon).toBe('pending:type:CP');
  });

  it('ne livre le statut « contrat temporaire » qu’aux lecteurs autorisés, ni en données ni en clé', async () => {
    const forEmployee = await generateCalendarVisualSnapshot(employee, paramsFromDialog({ teamId: null }));
    expect(people(forEmployee).map((person) => person.id)).toEqual(expect.arrayContaining([member.id, alphaMember.id]));
    expect(JSON.stringify(forEmployee)).not.toContain('temporaryContract');

    const forLimited = await generateCalendarVisualSnapshot(limited, paramsFromDialog({ teamId: team }));
    expect(people(forLimited).map((person) => person.id)).toContain(member.id);
    expect(JSON.stringify(forLimited)).not.toContain('temporaryContract');

    const forApprover = await generateCalendarVisualSnapshot(approver, paramsFromDialog({ teamId: team }));
    expect(people(forApprover).find((person) => person.id === member.id)!.temporaryContract).toBe(true);
    expect(people(forApprover).find((person) => person.id === approver.id)!.temporaryContract).toBe(false);
  });

  it('refuse une équipe étrangère et la vue globale sans permission globale', async () => {
    await expect(generateCalendarVisualSnapshot(actor, { ...period, teamId: foreignTeam })).rejects.toMatchObject({ code: 'invalid_team' });
    await expect(generateCalendarVisualSnapshot(limited, { ...period, teamId: 'toutes' })).rejects.toMatchObject({ code: 'invalid_team' });
    const allowed = await generateCalendarVisualSnapshot(limited, { ...period, teamId: team });
    expect(people(allowed).map((person) => person.id)).toContain(member.id);
    // Sans équipe demandée, un accès d'équipe ne s'élargit jamais à l'organisation.
    const fallback = await generateCalendarVisualSnapshot(limited, paramsFromDialog({ teamId: null }));
    expect(fallback.meta.scopeKind).not.toBe('all');
    expect(people(fallback).map((person) => person.id)).not.toContain(alphaMember.id);
  });

  it('trace le téléchargement effectif, pas la préparation de l’aperçu', async () => {
    const count = () => db.auditEvent.count({ where: { organizationId: org, action: 'export.calendar_visual' } });
    const before = await count();
    await generateCalendarVisualSnapshot(actor, paramsFromDialog({ teamId: null }));
    await generateCalendarVisualSnapshot(actor, paramsFromDialog({ teamId: team }));
    expect(await count()).toBe(before);

    const body = { debut: period.start, fin: period.end, equipe: 'toutes', includePending: true, recherche: 'elo', pendingOnly: false, format: 'pdf', layout: 'detailed', pageCount: 1, memberCount: 1 };
    const download = parseVisualExportDownload(body);
    if (!download.ok) throw new Error(download.message);
    await recordCalendarVisualDownload(actor, download.value);
    expect(await count()).toBe(before + 1);
    const event = await db.auditEvent.findFirstOrThrow({ where: { organizationId: org, action: 'export.calendar_visual' }, orderBy: { createdAt: 'desc' } });
    expect(event.actorId).toBe(actor.id);
    expect(event.data).toMatchObject({ scope: 'Toutes les équipes', scopeKind: 'all', start: period.start, end: period.end, format: 'pdf', layout: 'detailed', pageCount: 1, memberCount: 1, includePending: true, filters: { search: true, pendingOnly: false } });
    expect(JSON.stringify(event.data)).not.toContain('elo');

    const outside = parseVisualExportDownload({ ...body, equipe: foreignTeam });
    if (!outside.ok) throw new Error(outside.message);
    await expect(recordCalendarVisualDownload(actor, outside.value)).rejects.toMatchObject({ code: 'invalid_team' });
    await expect(recordCalendarVisualDownload(limited, download.value)).rejects.toMatchObject({ code: 'invalid_team' });
    expect(await count()).toBe(before + 1);
  });

  it('respecte la désactivation des exports', async () => {
    const current = await getFeatureConfiguration(actor);
    await updateFeatureConfiguration(actor, { expectedVersion: current.version, changes: { exports: false } });
    await expect(generateCalendarVisualSnapshot(actor, { ...period, teamId: team })).rejects.toMatchObject({ code: 'feature_disabled' });
    const download = parseVisualExportDownload({ debut: period.start, fin: period.end, equipe: team, format: 'png', pageCount: 1, memberCount: 3 });
    if (!download.ok) throw new Error(download.message);
    await expect(recordCalendarVisualDownload(actor, download.value)).rejects.toMatchObject({ code: 'feature_disabled' });
  });
});
