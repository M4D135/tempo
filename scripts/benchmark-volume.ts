/**
 * Mesure de volumétrie Tempo sur données SYNTHÉTIQUES uniquement.
 *
 * Usage (base jetable locale, jamais tempo/tempo_dev/tempo_staging/tempo_prod) :
 *   TEMPO_ENV=dev DATABASE_URL=postgresql://…@127.0.0.1:PORT/NOM_test \
 *     npx tsx scripts/benchmark-volume.ts --scenario small|large [--repetitions 7] [--concurrency 1|3] [--keep]
 *   … --purge synthetic-volume-…   retire une organisation synthétique conservée
 *
 * Le script crée sa propre organisation synthétique, mesure des services de
 * lecture réels après un tour de chauffe, imprime un rapport JSON agrégé puis
 * retire ses seules lignes. En cas d’échec, les données sont conservées pour
 * inspection et leur identifiant est affiché.
 *
 * Le rapport décrit ce matériel et ces scénarios : ce n’est ni une garantie de
 * capacité, ni une mesure de la volumétrie réelle.
 */
import 'dotenv/config';
import { performance } from 'node:perf_hooks';
import { db } from '../src/server/db';
import { addDays, todayISO } from '../src/lib/dates';
import { civilTimeToInstant } from '../src/lib/shift-time';
import { assertDestructiveDevelopmentDatabase, databaseTarget } from '../src/server/domain/database-target';
import { periodBoundsForYear, periodYearForDate, type LeavePeriodConfig } from '../src/server/domain/period';
import { defaultTeamPlanningSettings } from '../src/server/domain/team-planning';
import { getBalances, postTransaction } from '../src/server/services/balances';
import { getTeamPlanningWorkspace } from '../src/server/services/team-planning';
import { withSerializable } from '../src/server/services/transactions';
import { withTestLedgerCleanup } from '../tests/helpers/test-db-cleanup';

const SCENARIOS = {
  small: { users: 25, teams: 5, requests: 1_000 },
  large: { users: 250, teams: 25, requests: 10_000 },
} as const;
type ScenarioName = keyof typeof SCENARIOS;
const SLUG_PREFIX = 'synthetic-volume-';
const REFUSED_DATABASES = ['tempo', 'tempo_dev', 'tempo_staging', 'tempo_prod'];
const WINDOW_DAYS = 42;
const USAGE = 'Usage : benchmark-volume.ts --scenario small|large [--repetitions N≥7] [--concurrency 1|3] [--keep] | --purge synthetic-volume-…';

export interface VolumeOptions { scenario: ScenarioName | null; repetitions: number; concurrency: 1 | 3; keep: boolean; purge: string | null }

export function parseVolumeOptions(argv: string[]): VolumeOptions {
  const options: VolumeOptions = { scenario: null, repetitions: 7, concurrency: 1, keep: false, purge: null };
  const seen = new Set<string>();
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (seen.has(arg)) throw new Error(USAGE);
    seen.add(arg);
    if (arg === '--keep') { options.keep = true; continue; }
    const value = argv[++index];
    if (value === undefined || value.startsWith('--')) throw new Error(USAGE);
    if (arg === '--scenario' && (value === 'small' || value === 'large')) options.scenario = value;
    else if (arg === '--repetitions' && /^\d{1,3}$/.test(value) && Number(value) >= 7 && Number(value) <= 200) options.repetitions = Number(value);
    else if (arg === '--concurrency' && (value === '1' || value === '3')) options.concurrency = value === '3' ? 3 : 1;
    else if (arg === '--purge' && /^synthetic-volume-[a-z0-9-]{1,80}$/.test(value)) options.purge = value;
    else throw new Error(USAGE);
  }
  if ((options.scenario === null) === (options.purge === null)) throw new Error(USAGE);
  if (options.purge !== null && (options.keep || seen.has('--repetitions') || seen.has('--concurrency'))) throw new Error(USAGE);
  return options;
}

/** Refuse toute cible qui n’est pas une base jetable locale suffixée `_test`. */
export function assertVolumeTarget(databaseUrl: string | undefined, environment: string | undefined) {
  if (!databaseUrl || environment !== 'dev') throw new Error('Mesure réservée à TEMPO_ENV=dev avec une DATABASE_URL explicite.');
  assertDestructiveDevelopmentDatabase(databaseUrl, environment);
  const target = databaseTarget(databaseUrl);
  if (!target.databaseName.endsWith('_test') || REFUSED_DATABASES.includes(target.databaseName)) {
    throw new Error('Mesure réservée à une base jetable locale suffixée « _test ». Créez-en une dédiée avant de relancer.');
  }
  return target;
}

/** Rang le plus proche : valeur sous laquelle se trouve la proportion demandée. */
export function percentile(sortedAscending: readonly number[], proportion: number): number {
  if (sortedAscending.length === 0) return 0;
  return sortedAscending[Math.min(sortedAscending.length - 1, Math.max(0, Math.ceil(sortedAscending.length * proportion) - 1))];
}

interface Sample { operation: string; durationMs: number; resultSize: number }
interface Task { operation: string; run: () => Promise<number> }

export function aggregateSamples(samples: readonly Sample[]) {
  const groups = new Map<string, Sample[]>();
  for (const sample of samples) groups.set(sample.operation, [...(groups.get(sample.operation) ?? []), sample]);
  const round = (value: number) => Math.round(value * 100) / 100;
  return Object.fromEntries([...groups].map(([operation, group]) => {
    const durations = group.map((sample) => sample.durationMs).sort((a, b) => a - b);
    const sizes = group.map((sample) => sample.resultSize);
    return [operation, { calls: group.length, medianMs: round(percentile(durations, 0.5)), p95Ms: round(percentile(durations, 0.95)), maxMs: round(durations[durations.length - 1]),
      minResultSize: Math.min(...sizes), maxResultSize: Math.max(...sizes) }];
  }));
}

/** Concurrence bornée : au plus `concurrency` lectures simultanées. */
async function runTasks(tasks: readonly Task[], concurrency: number): Promise<Sample[]> {
  const samples: Sample[] = [];
  let next = 0;
  const worker = async () => {
    while (next < tasks.length) {
      const task = tasks[next++];
      const started = performance.now();
      const resultSize = await task.run();
      samples.push({ operation: task.operation, durationMs: performance.now() - started, resultSize });
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, tasks.length) }, worker));
  return samples;
}

async function purgeSynthetic(organizationId: string) {
  const organization = await db.organization.findUnique({ where: { id: organizationId }, select: { slug: true } });
  if (!organization?.slug.startsWith(SLUG_PREFIX)) throw new Error('Purge refusée : ce n’est pas une organisation synthétique de ce script.');
  const inOrg = { organizationId };
  await withTestLedgerCleanup((tx) => tx.leaveBalanceTransaction.deleteMany({ where: { account: { user: inOrg } } }));
  await db.leaveBalanceAccount.deleteMany({ where: { user: inOrg } });
  await db.notification.deleteMany({ where: { user: inOrg } });
  await db.auditEvent.deleteMany({ where: inOrg });
  await db.leaveRequest.deleteMany({ where: inOrg });
  await db.teamShift.deleteMany({ where: inOrg });
  await db.teamPlanningDraft.deleteMany({ where: inOrg });
  await db.teamPlanningConfig.deleteMany({ where: inOrg });
  await db.user.updateMany({ where: inOrg, data: { primaryTeamId: null } });
  await db.team.deleteMany({ where: inOrg });
  await db.leaveType.deleteMany({ where: inOrg });
  await db.userAclRole.deleteMany({ where: { user: inOrg } });
  await db.user.deleteMany({ where: inOrg });
  await db.aclRole.deleteMany({ where: inOrg });
  await db.organization.delete({ where: { id: organizationId } });
}

async function buildFixtures(scenario: ScenarioName, slug: string) {
  const size = SCENARIOS[scenario];
  const timezone = 'Europe/Paris';
  const leavePeriod: LeavePeriodConfig = { startMonth: 4, startDay: 1 };
  const today = todayISO(timezone);
  const windowStart = addDays(today, 7);
  const windowEnd = addDays(windowStart, WINDOW_DAYS - 1);
  const organizationId = (await db.organization.create({ data: { name: `Volumétrie synthétique ${scenario}`, slug, timezone, settings: { leavePeriod: { ...leavePeriod } } } })).id;

  const role = await db.aclRole.create({ data: { organizationId, name: 'Pilotage synthétique', permissions: ['team.manage', 'calendar.view.all', 'calendar.view.team', 'request.view.all'] } });
  const manager = await db.user.create({ data: { organizationId, email: `manager@${slug}.invalid`, firstName: 'Pilote', lastName: 'Synthétique', timezone } });
  await db.userAclRole.create({ data: { userId: manager.id, roleId: role.id } });
  const teamIds: string[] = [];
  for (let team = 0; team < size.teams; team++) {
    teamIds.push((await db.team.create({ data: { organizationId, name: `Équipe synthétique ${team + 1}`, managerId: manager.id } })).id);
  }
  const perTeam = size.users / size.teams;
  await db.user.createMany({ data: Array.from({ length: size.users - 1 }, (_, index) => ({ organizationId, email: `personne-${index + 1}@${slug}.invalid`,
    firstName: 'Personne', lastName: `Synthétique ${index + 1}`, timezone, primaryTeamId: teamIds[Math.floor((index + 1) / perTeam)] })) });
  await db.user.update({ where: { id: manager.id }, data: { primaryTeamId: teamIds[0] } });
  const users = await db.user.findMany({ where: { organizationId }, select: { id: true, primaryTeamId: true }, orderBy: { email: 'asc' } });

  const leaveTypeId = (await db.leaveType.create({ data: { organizationId, code: 'SYNTH', label: 'Absence synthétique', requiresBalance: true } })).id;
  const bounds = periodBoundsForYear(periodYearForDate(today, leavePeriod), leavePeriod);
  await db.leaveBalanceAccount.createMany({ data: users.map((user) => ({ userId: user.id, leaveTypeId, ...bounds })) });
  const accounts = await db.leaveBalanceAccount.findMany({ where: { user: { organizationId } }, select: { id: true } });
  // Le grand livre passe toujours par postTransaction, par lots pour borner la durée d’une transaction.
  for (let offset = 0; offset < accounts.length; offset += 25) {
    await withSerializable(async (tx) => {
      for (const account of accounts.slice(offset, offset + 25)) {
        await postTransaction(tx, { accountId: account.id, type: 'ALLOCATION', quantity: 25, effectiveDate: bounds.periodStart, reason: 'Allocation synthétique' });
        await postTransaction(tx, { accountId: account.id, type: 'ADJUSTMENT', quantity: -1.5, effectiveDate: today, reason: 'Ajustement synthétique' });
      }
    }, { timeout: 60_000 });
  }

  // Demandes sans chevauchement pour une même personne : une tous les trois
  // jours, d’un ou deux jours, dont une partie tombe dans la fenêtre mesurée.
  const perUser = size.requests / size.users;
  const requests = users.flatMap((user, userIndex) => Array.from({ length: perUser }, (_, index) => {
    const startDate = addDays(windowStart, (index - (perUser - 10)) * 3 + (userIndex % 3));
    const days = 1 + (index % 2);
    const status = index % 10 < 7 ? 'APPROVED' as const : index % 10 < 9 ? 'PENDING' as const : 'CANCELLED' as const;
    return { organizationId, userId: user.id, leaveTypeId, startDate, endDate: addDays(startDate, days - 1), startPart: 'FULL' as const, endPart: 'FULL' as const, chargedQuantity: days, status };
  }));
  for (let offset = 0; offset < requests.length; offset += 1_000) await db.leaveRequest.createMany({ data: requests.slice(offset, offset + 1_000) });

  // Planning publié réel : une affectation par personne et par jour sur la fenêtre.
  const settings = defaultTeamPlanningSettings(windowStart, timezone);
  const settingsJson = JSON.parse(JSON.stringify(settings));
  let shifts = 0;
  for (const teamId of teamIds) {
    await db.teamPlanningConfig.create({ data: { organizationId, teamId, version: 1, effectiveFrom: windowStart, mode: settings.mode, timeZone: timezone, settings: settingsJson, createdById: manager.id } });
    const draft = await db.teamPlanningDraft.create({ data: { organizationId, teamId, startDate: windowStart, endDate: windowEnd, configVersion: 1,
      settingsSnapshot: { revisions: [{ version: 1, effectiveFrom: windowStart, settings: settingsJson }] }, status: 'PUBLISHED', createdById: manager.id, publishedById: manager.id, publishedAt: new Date() } });
    const rows = users.filter((user) => user.primaryTeamId === teamId).flatMap((user) => Array.from({ length: WINDOW_DAYS }, (_, day) => {
      const date = addDays(windowStart, day);
      const slot = settings.slots[day % settings.slots.length];
      return { organizationId, teamId, draftId: draft.id, userId: user.id, date, slotCode: slot.code, positionCode: settings.positions[0].code,
        startMinute: slot.startMinute, endMinute: slot.endMinute, endDayOffset: slot.endDayOffset, breakMinutes: slot.breakMinutes, timeZone: timezone,
        startsAt: civilTimeToInstant(date, slot.startMinute, timezone), endsAt: civilTimeToInstant(addDays(date, slot.endDayOffset), slot.endMinute, timezone), active: true };
    }));
    for (let offset = 0; offset < rows.length; offset += 1_000) await db.teamShift.createMany({ data: rows.slice(offset, offset + 1_000) });
    shifts += rows.length;
  }

  const inOrg = { organizationId };
  const counts = { users: await db.user.count({ where: inOrg }), teams: await db.team.count({ where: inOrg }), requests: await db.leaveRequest.count({ where: inOrg }),
    accounts: accounts.length, ledgerEntries: await db.leaveBalanceTransaction.count({ where: { account: { user: inOrg } } }), shifts: await db.teamShift.count({ where: inOrg }) };
  const expected = { users: size.users, teams: size.teams, requests: size.requests, accounts: size.users, ledgerEntries: size.users * 2, shifts };
  if (JSON.stringify(counts) !== JSON.stringify(expected) || shifts !== size.users * WINDOW_DAYS) {
    throw new Error(`Fixtures incohérentes : ${JSON.stringify(counts)} au lieu de ${JSON.stringify(expected)}`);
  }
  return { organizationId, manager, users, teamIds, today, windowStart, windowEnd, timezone, leavePeriod, counts, perTeam };
}

let clientUsed = false;

async function main() {
  const options = parseVolumeOptions(process.argv.slice(2));
  const target = assertVolumeTarget(process.env.DATABASE_URL, process.env.TEMPO_ENV);
  clientUsed = true;
  if (options.purge) {
    const organization = await db.organization.findUnique({ where: { slug: options.purge }, select: { id: true } });
    if (!organization) throw new Error('Organisation synthétique introuvable.');
    await purgeSynthetic(organization.id);
    console.log(JSON.stringify({ purged: options.purge }));
    return;
  }
  const scenario = options.scenario!;
  const slug = `${SLUG_PREFIX}${scenario}-${Date.now().toString(36)}`;
  let completed = false;
  try {
    const buildStarted = performance.now();
    const fixtures = await buildFixtures(scenario, slug);
    const buildMs = Math.round(performance.now() - buildStarted);
    const actor = await db.user.findUniqueOrThrow({ where: { id: fixtures.manager.id } });

    const tasks: Task[] = [
      ...fixtures.teamIds.map((teamId) => ({ operation: 'getTeamPlanningWorkspace', run: async () => {
        const workspace = await getTeamPlanningWorkspace(actor, teamId, fixtures.windowStart, fixtures.windowEnd);
        const published = workspace.published.length;
        // Une lecture vide ne mesurerait rien : le planning publié de l’équipe doit revenir en entier.
        if (published !== fixtures.perTeam * WINDOW_DAYS) throw new Error(`Planning incomplet pour une équipe : ${published} affectation(s).`);
        return published;
      } })),
      ...fixtures.users.map((user) => ({ operation: 'getBalances', run: async () => {
        const balances = await getBalances(user.id, fixtures.today, undefined, fixtures.organizationId);
        if (balances.length !== 1 || balances[0].summary.available !== 23.5) throw new Error('Solde synthétique inattendu.');
        return balances.length;
      } })),
    ];

    await runTasks(tasks, options.concurrency); // tour de chauffe, non mesuré
    const samples: Sample[] = [];
    const measureStarted = performance.now();
    for (let repetition = 0; repetition < options.repetitions; repetition++) samples.push(...await runTasks(tasks, options.concurrency));
    const measureMs = Math.round(performance.now() - measureStarted);
    const [{ version }] = await db.$queryRaw<Array<{ version: string }>>`SELECT version() AS version`;

    console.log(JSON.stringify({
      kind: 'tempo-volume-benchmark',
      generatedAt: new Date().toISOString(),
      environment: { node: process.version, postgres: version.split(' ').slice(0, 2).join(' '), gitCommit: process.env.GIT_COMMIT ?? 'non renseigné', database: target.databaseName },
      scenario: { name: scenario, ...SCENARIOS[scenario], windowDays: WINDOW_DAYS, leavePeriod: fixtures.leavePeriod },
      fixtures: fixtures.counts,
      measurement: { warmupPasses: 1, repetitions: options.repetitions, concurrency: options.concurrency, fixtureBuildMs: buildMs, measuredWallMs: measureMs },
      operations: aggregateSamples(samples),
      limits: ['Données synthétiques, sans personne réelle', 'Lectures en processus, sans réseau ni rendu de page', 'Valable pour ce matériel et ces scénarios seulement'],
    }, null, 2));
    completed = true;
    if (options.keep) console.error(`Données synthétiques conservées : --purge ${slug}`);
    else await purgeSynthetic(fixtures.organizationId);
  } finally {
    if (!completed) console.error(`Échec : données synthétiques éventuelles conservées pour inspection (--purge ${slug}).`);
  }
}

if (process.argv[1]?.endsWith('benchmark-volume.ts')) {
  main()
    .catch((error) => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; })
    // Cible refusée : le client n’a jamais été créé, ne pas le solliciter pour le fermer.
    .finally(() => (clientUsed ? db.$disconnect() : undefined));
}
