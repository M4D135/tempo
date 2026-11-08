// Lot 17 (suite du constat X4) : chargeur du bandeau de supervision. Chaque
// cas tourne dans une transaction annulée, sur une table JobRun vidée pour
// lui seul : aucune exécution réelle ni autre test n'interfère.
import { describe, expect, it } from 'vitest';
import type { Prisma } from '@/generated/prisma/client';
import { db } from '@/server/db';
import { loadJobHealthBanner, type JobHealthBanner } from '@/server/services/job-health';

const ROLLBACK = new Error('rollback');
const at = (iso: string) => new Date(iso);
// Lundi 5 octobre 2026, 10:30 à Paris.
const NOW = at('2026-10-05T08:30:00Z');
const superAdmin = { isSuperAdmin: true, timezone: 'Europe/Paris' };

async function withRuns(rows: Prisma.JobRunCreateManyInput[], viewer = superAdmin): Promise<JobHealthBanner | null> {
  let banner: JobHealthBanner | null = null;
  await db.$transaction(async (tx) => {
    await tx.jobRun.deleteMany({});
    if (rows.length) await tx.jobRun.createMany({ data: rows });
    banner = await loadJobHealthBanner(viewer, { now: NOW, client: tx });
    throw ROLLBACK;
  }).catch((error: unknown) => { if (error !== ROLLBACK) throw error; });
  return banner;
}

const done = (job: string, startedAt: string, status: 'SUCCEEDED' | 'FAILED' = 'SUCCEEDED', errorCode: string | null = null): Prisma.JobRunCreateManyInput => ({
  job, status, startedAt: at(startedAt), finishedAt: new Date(at(startedAt).getTime() + 60_000), errorCode,
});
const healthy = [
  done('accrual', '2026-09-30T23:30:10Z'), done('attendance-reminders', '2026-10-05T08:00:20Z'),
  done('closeout', '2026-10-05T02:05:05Z'), done('email-outbox', '2026-10-05T08:00:10Z'),
  done('offboarding-sweep', '2026-10-05T01:50:00Z'), done('projection', '2026-10-01T00:10:00Z'),
  done('reminders', '2026-10-05T06:03:00Z'), done('retention', '2026-10-05T02:30:00Z'),
  done('shift-swap-expiry', '2026-10-05T08:25:00Z'),
];

describe.skipIf(!process.env.DATABASE_URL)('bandeau de supervision des tâches', () => {
  it('reste invisible pour qui n’administre pas la plateforme, même en cas d’échec', async () => {
    const rows = [done('accrual', '2026-10-01T00:00:00Z', 'FAILED', 'item_failures')];
    expect(await withRuns(rows, { isSuperAdmin: false, timezone: 'Europe/Paris' })).toBeNull();
  });

  it('ne dit rien sur une installation neuve (table vide) ni quand tout a tourné', async () => {
    expect(await withRuns([])).toEqual({ alerts: [], unavailable: false });
    expect(await withRuns(healthy)).toEqual({ alerts: [], unavailable: false });
  });

  it('dit quelle tâche échoue, depuis quand, et quoi faire', async () => {
    const rows = [
      ...healthy.filter((row) => row.job !== 'accrual' && row.job !== 'reminders'),
      done('accrual', '2026-09-01T00:00:00Z'),
      done('accrual', '2026-09-30T23:31:00Z', 'FAILED', 'item_failures'),
      done('accrual', '2026-09-30T23:41:00Z', 'FAILED', 'PrismaClientInitializationError'),
      done('reminders', '2026-10-04T06:02:00Z'),
    ];
    const banner = await withRuns(rows);
    expect(banner?.unavailable).toBe(false);
    expect(banner?.alerts.map((alert) => [alert.job, alert.severity])).toEqual([['accrual', 'danger'], ['reminders', 'warning']]);
    const [failed, late] = banner!.alerts;
    expect(failed.title).toBe('Tâche « Acquisition mensuelle des droits » : en échec');
    // Premier échec après le dernier succès, à l'heure de Paris.
    expect(failed.detail).toContain('En échec depuis le 1 oct. 2026, 01:31');
    expect(failed.detail).toContain('code PrismaClientInitializationError');
    expect(failed.action).toContain('systemctl --user start tempo-accrual.service');
    expect(late.detail).toBe('Prévue le 5 oct. 2026, 08:00, elle n’a pas tourné depuis le 4 oct. 2026, 08:02.');
  });

  it('signale une lecture impossible au lieu de se taire', async () => {
    const broken = { jobRun: { findFirst: async () => { throw Object.assign(new Error('connexion refusée'), { code: 'ECONNREFUSED' }); } } };
    expect(await loadJobHealthBanner(superAdmin, { now: NOW, client: broken as never })).toEqual({ alerts: [], unavailable: true });
  });
});
