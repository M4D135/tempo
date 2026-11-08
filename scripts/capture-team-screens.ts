// Captures natives de la vitrine, exclusivement sur la base locale fictive dédiée.
// DATABASE_URL=postgresql://…@127.0.0.1:54339/tempo_landing_capture_test TEMPO_ENV=dev
// pnpm exec tsx scripts/capture-team-screens.ts seed|capture
// Préparer une base vide et migrée, puis seed. Pour capture, démarrer le build
// standalone existant avec E2E_DATABASE_URL identique, E2E_BASE_URL=http://127.0.0.1:3106
// via scripts/start-e2e-standalone.ts. SMTP_HOST/USER/PASS et MAIL_FROM doivent
// être vides. Arrêter uniquement ce serveur après capture, jamais le PostgreSQL partagé.
// Le script ne purge rien, ne lit aucun fichier PROD et ne retouche pas le DOM.
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { chromium, expect } from '@playwright/test';
import { db } from '../src/server/db';
import { hashPassword } from '../src/server/auth-password';
import { addDays, isoWeekday, todayISO } from '../src/lib/dates';
import { civilTimeToInstant } from '../src/lib/shift-time';
import { assertDestructiveDevelopmentDatabase } from '../src/server/domain/database-target';
import { defaultTeamPlanningSettings, generateTeamPlanning, parseTeamPlanningSettings, teamShiftMinutes, type PlanningMember } from '../src/server/domain/team-planning';
import { generateTeamPlanningDraft, saveTeamPlanningConfig, saveTeamCycleAssignment, simulateTeamPlanningDraft, publishTeamPlanningDraft } from '../src/server/services/team-planning';
import { saveTeamRotationGroup } from '../src/server/services/team-rotation-groups';
import { saveAttendancePolicy, recordAttendancePunch } from '../src/server/services/attendance';
import type { Prisma } from '../src/generated/prisma/client';

const databaseUrl = process.env.DATABASE_URL ?? '';
assertDestructiveDevelopmentDatabase(databaseUrl, process.env.TEMPO_ENV);
const target = new URL(databaseUrl);
if (target.hostname !== '127.0.0.1' || target.port !== '54339' || target.pathname !== '/tempo_landing_capture_test') throw new Error('Seule la base de capture locale dédiée est autorisée.');
if ([process.env.SMTP_HOST, process.env.SMTP_USER, process.env.SMTP_PASS, process.env.MAIL_FROM].some(Boolean)) throw new Error('La capture exige SMTP désactivé.');
const base = 'http://127.0.0.1:3106';
const manifestPath = '/tmp/tempo-landing-capture-manifest.json';
const password = process.env.CAPTURE_PASSWORD || 'tempo-local-capture-only';
const email = 'camille@horizon.example.test';
const timeZone = 'Europe/Paris';
type Manifest = { teamId: string; start: string; end: string; workDate: string; marker: string };
const json = (value: unknown) => JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;

async function seed() {
  if (await db.organization.count()) throw new Error('Cette fixture exige une base de capture vide ; elle ne purge aucune donnée.');
  const today = todayISO(timeZone);
  const start = addDays(today, 8 - isoWeekday(today));
  const end = addDays(start, 13);
  const localHour = Number(new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', hourCycle: 'h23' }).format(new Date()));
  const currentSlot = localHour < 6 || localHour >= 22 ? 'N' : localHour < 14 ? 'M' : 'A';
  const workDate = localHour < 6 ? addDays(today, -1) : today;
  const organization = await db.organization.create({ data: { name: 'Horizon · démonstration fictive', slug: 'horizon-capture-fictive', timezone: timeZone, dailyMessagesEnabled: false, settings: { captureOnly: true } } });
  const names = [['Camille', 'Leroux'], ['Emma', 'Roux'], ['Noah', 'Petit'], ['Inès', 'Laurent'], ['Sami', 'Moreau'], ['Jules', 'Perrin']];
  const users = [];
  for (const [firstName, lastName] of names) users.push(await db.user.create({ data: { organizationId: organization.id, email: users.length ? `personne-${users.length}@horizon.example.test` : email, firstName, lastName, role: users.length ? 'EMPLOYEE' : 'ADMIN', isSuperAdmin: users.length === 0, passwordHash: await hashPassword(password), timezone: timeZone } }));
  const manager = users[0];
  const team = await db.team.create({ data: { organizationId: organization.id, name: 'Atelier Horizon · équipe fictive', managerId: manager.id, color: '#6D6AE4' } });
  await db.user.updateMany({ where: { organizationId: organization.id }, data: { primaryTeamId: team.id } });
  manager.primaryTeamId = team.id;
  const settings = parseTeamPlanningSettings({ ...defaultTeamPlanningSettings(start, timeZone), mode: 'CYCLE', respectHolidays: false, minRestMinutes: 660, maxWeekMinutes: 3600,
    restSeverity: 'WARN', weeklyHoursSeverity: 'WARN', coverageWeekdays: [1,2,3,4,5,6,7],
    slots: [
      { code: 'M', label: 'Matin', startMinute: 360, endMinute: 840, endDayOffset: 0, breakMinutes: 15, plannedBreaks: [{ startMinute: 600, dayOffset: 0, durationMinutes: 15 }] },
      { code: 'A', label: 'Après-midi', startMinute: 840, endMinute: 1320, endDayOffset: 0, breakMinutes: 15, plannedBreaks: [{ startMinute: 1080, dayOffset: 0, durationMinutes: 15 }] },
      { code: 'N', label: 'Nuit', startMinute: 1320, endMinute: 360, endDayOffset: 1, breakMinutes: 15, plannedBreaks: [{ startMinute: 120, dayOffset: 1, durationMinutes: 15 }] },
      { code: 'J', label: 'Journée', startMinute: 540, endMinute: 1020, endDayOffset: 0, breakMinutes: 60, plannedBreaks: [{ startMinute: 720, dayOffset: 0, durationMinutes: 60 }] },
    ],
    positions: [{ code: 'PRODUCTION', label: 'Production', skillIds: [], minimumBySlot: { M: 0, A: 0, N: 0, J: 0 } }, { code: 'COORDINATION', label: 'Coordination', skillIds: [], minimumBySlot: { M: 0, A: 0, N: 0, J: 0 } }],
    cycle: { anchorDate: start, days: ['M','M','A','A','N','N',null,null,null,null] },
    namedCycles: [{ code: 'BUREAU', label: 'Bureau · semaine classique', anchorDate: start, days: ['J','J','J','J','J',null,null] }],
    coverageOverrides: [{ id: 'pointe-lundi', startDate: start, endDate: start, slotCode: 'M', positionCode: 'PRODUCTION', required: 1, startMinute: 540, endMinute: 600, endDayOffset: 0 }],
  });
  await saveTeamPlanningConfig(manager, team.id, 0, start, settings);
  for (let i = 0; i < users.length; i++) await saveTeamCycleAssignment(manager, team.id, { userId: users[i].id, startDate: start, endDate: end, offset: i === 0 ? 0 : [0,0,2,4,6][i-1], cycleCode: i === 0 ? 'BUREAU' : null, positionCode: i === 0 ? 'COORDINATION' : 'PRODUCTION' });
  for (const [name, userIds] of [['Équipe A · matin', [users[1].id,users[2].id]], ['Équipe B · rotation', [users[3].id,users[4].id]], ['Appui · journée', [manager.id,users[5].id]]] as const) await saveTeamRotationGroup(manager, team.id, { name, userIds: [...userIds], active: true });
  const draft = await generateTeamPlanningDraft(manager, team.id, { startDate: start, endDate: end, configVersion: 1, name: 'Organisation de septembre · démonstration' });
  const simulation = await simulateTeamPlanningDraft(manager, draft.id, draft.version);
  if (!simulation.canPublish) throw new Error(`Fixture non publiable : ${simulation.issues.map((issue) => issue.code).join(', ')}`);
  await publishTeamPlanningDraft(manager, draft.id, draft.version, simulation.hash, 'Organisation fictive pour la vitrine : les avertissements ont été examinés dans cette base de démonstration.');
  await saveAttendancePolicy(manager, team.id, 0, { effectiveFrom: addDays(today, -14), timeZone, attendanceEnabled: true, webClockEnabled: true, workDayStartMinutes: 0, attendanceToleranceMinutes: 10, reminderEnabled: false });

  // Journée historique fictive : horaires calculés par le moteur pur, puis
  // pointages passés créés par le service qui contrôle leur ordre et leur état.
  const historySettings = parseTeamPlanningSettings({ ...settings, coverageOverrides: [], cycle: { anchorDate: workDate, days: [currentSlot] } });
  const history = await db.teamPlanningDraft.create({ data: { organizationId: organization.id, teamId: team.id, createdById: manager.id, name: 'Service de démonstration', startDate: workDate, endDate: workDate, configVersion: 1, status: 'PUBLISHED', publishedAt: new Date(), settingsSnapshot: { revisions: [{ version: 1, effectiveFrom: workDate, settings: json(historySettings) }] } } });
  const member: PlanningMember = { id: manager.id, primaryTeamId: team.id, memberships: [], schedule: null, holidays: new Set(), requests: [], skillIds: [] };
  const night = generateTeamPlanning({ teamId: team.id, start: workDate, end: workDate, settings: historySettings, members: [member], assignments: [{ userId: manager.id, startDate: workDate, endDate: workDate, offset: 0, positionCode: 'COORDINATION' }] })[0];
  if (teamShiftMinutes(night) !== 465) throw new Error('Durée de la nuit fictive incorrecte.');
  await db.teamShift.create({ data: { ...night, id: randomUUID(), organizationId: organization.id, draftId: history.id, active: true, requiredSkillIds: json(night.requiredSkillIds), plannedBreaks: json(night.plannedBreaks) } });
  const entryMinute = historySettings.slots.find((slot) => slot.code === currentSlot)!.startMinute;
  for (const [kind, minute] of [['IN', entryMinute], ['BREAK_START', entryMinute + 60], ['BREAK_END', entryMinute + 75]] as const) {
    const occurredAt = civilTimeToInstant(workDate, minute, timeZone);
    if (occurredAt >= new Date() || kind !== 'IN' && civilTimeToInstant(workDate, entryMinute + 75, timeZone) >= new Date()) continue; // Pause complète seulement, aucun pointage futur.
    await db.$transaction((tx) => recordAttendancePunch(tx, { organizationId: organization.id, teamId: team.id, userId: manager.id, kind, occurredAt, source: 'WEB', sourceKey: `capture-${kind}`, payloadHash: 'fixture-fictive-v1', actorId: manager.id }));
  }
  const manifest: Manifest = { teamId: team.id, start, end, workDate, marker: 'donnees-entierement-fictives' };
  writeFileSync(manifestPath, JSON.stringify(manifest));
  console.log('Fixture fictive créée : six personnes, trois groupes, planning publié et badgeuse en service.');
}

async function capture() {
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Manifest;
  if (manifest.marker !== 'donnees-entierement-fictives') throw new Error('Manifest de capture non reconnu.');
  const orgs = await db.organization.findMany({ select: { slug: true } });
  if (orgs.length !== 1 || orgs[0].slug !== 'horizon-capture-fictive') throw new Error('La base ne correspond pas à la fixture autorisée.');
  mkdirSync(resolve('public/screenshots'), { recursive: true });
  const browser = await chromium.launch({ channel: 'chrome' });
  try {
    for (const theme of ['light','dark']) {
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, locale: 'fr-FR', timezoneId: timeZone, reducedMotion: 'reduce', colorScheme: theme === 'dark' ? 'dark' : 'light' });
      await context.addInitScript((value) => { localStorage.setItem('tempo-theme', value); }, theme);
      const page = await context.newPage();
      page.setDefaultTimeout(15000);
      await page.goto(`${base}/login`);
      await page.getByLabel('Adresse email').fill(email);
      await page.getByLabel('Mot de passe').fill(password);
      await page.getByRole('button', { name: 'Se connecter', exact: true }).click();
      await page.waitForURL('**/accueil');
      const shot = async (name: string) => {
        await page.evaluate(() => document.fonts.ready);
        await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
        await page.screenshot({ path: resolve(`public/screenshots/${name}-${theme}.jpg`), type: 'jpeg', quality: 85, animations: 'disabled' });
      };
      await page.goto(`${base}/planning-equipe?equipe=${manifest.teamId}&debut=${manifest.start}&fin=${manifest.end}`);
      const published = page.getByRole('region', { name: 'Planning publié', exact: true });
      await expect(published.getByText('Camille Leroux', { exact: true })).toBeVisible();
      await published.evaluate((element) => window.scrollTo(0, element.getBoundingClientRect().top + scrollY - 88));
      await shot('team-planning');
      await page.goto(`${base}/pointage?teamId=${manifest.teamId}`);
      await expect(page.getByRole('region', { name: 'Ma badgeuse', exact: true })).toContainText('En service');
      await shot('attendance');
      await page.goto(`${base}/admin/equipes/${manifest.teamId}/configuration?step=tools&date=${manifest.start}`);
      await expect(page.getByRole('heading', { name: 'Configuration de l’équipe', exact: true })).toBeVisible();
      await page.getByLabel('Filtrer les fonctionnalités', { exact: true }).selectOption('Planning');
      await page.evaluate(() => window.scrollTo(0, 432));
      await shot('team-setup');
      await context.close();
    }
  } finally { await browser.close(); }
  console.log('Six captures natives JPEG 1440×900, qualité 85, écrites dans public/screenshots.');
}

async function main() {
  try {
    if (process.argv[2] === 'seed') await seed();
    else if (process.argv[2] === 'capture') await capture();
    else throw new Error('Indiquez seed ou capture.');
  } finally { await db.$disconnect(); }
}
void main().catch((error) => { console.error(error); process.exitCode = 1; });
