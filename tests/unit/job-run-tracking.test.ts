// Relecture croisée de la vague 3 (lot 17) : l'échec d'écriture du suivi JobRun
// est journalisé sans message ni identifiant de connexion. Une erreur porteuse
// d'une adresse de base, d'un mot de passe et d'une pile ne doit rien en laisser
// passer dans la ligne de journal.
import { describe, expect, it, vi } from 'vitest';
import { trackJobRun, type TrackOptions } from '../../scripts/lib/job-run';

const SECRET_URL = 'postgresql://tempo_prod:m0t-de-passe@db.interne.example:5432/tempo_prod';

function leakyError(code: unknown) {
  const error = Object.assign(new Error(`connexion refusée à ${SECRET_URL} pour lea.martin@example.test`), { code });
  error.stack = `Error: ${SECRET_URL}\n    at connect (/srv/tempo/node_modules/pg/lib/client.js:1:1)`;
  return error;
}

function failingClient(error: Error): NonNullable<TrackOptions['client']> {
  const fail = async () => { throw error; };
  return { jobRun: { create: fail, update: fail } } as unknown as NonNullable<TrackOptions['client']>;
}

describe('journal d’un échec d’écriture du suivi des tâches', () => {
  it.each([
    ['un code technique', 'ECONNREFUSED', 'Error:ECONNREFUSED'],
    ['un code porteur de l’adresse', SECRET_URL, 'Error'],
  ])('ne garde que la tâche, l’étape et %s', async (_label, code, expected) => {
    const logTracking = vi.fn();
    const result = await trackJobRun('reminders', async () => ({ summary: { sent: 1 } }), {
      client: failingClient(leakyError(code)),
      clock: () => new Date('2031-01-06T08:00:00Z'),
      logTracking,
    });
    expect(result).toEqual({ status: 'SUCCEEDED', exitCode: 0 });
    expect(logTracking.mock.calls.map(([line]) => JSON.parse(line))).toEqual([
      { job: 'job.run', task: 'reminders', step: 'start', error: 'job_run_write_failed', code: expected },
      { job: 'job.run', task: 'reminders', step: 'finish', error: 'job_run_write_failed', code: expected },
    ]);
    for (const [line] of logTracking.mock.calls) {
      for (const secret of ['m0t-de-passe', 'db.interne', 'tempo_prod', 'lea.martin', 'node_modules']) expect(line).not.toContain(secret);
    }
  });
});
