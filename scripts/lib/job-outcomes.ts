/**
 * Issue (JobOutcome) de chaque tâche planifiée à partir du résultat de son
 * service (constat X4, lot 17). Fonctions pures, sans base ni effet à l'import :
 * les scripts scripts/run-*.ts s'en servent et tests/unit/job-script-outcomes
 * les vérifie.
 *
 * Règle commune : un seul élément en échec fait échouer la tâche. trackJobRun
 * écrit alors une ligne JobRun FAILED (« item_failures ») et rend le code de
 * sortie 1, qui déclenche tempo-alert@. Une reprise programmée (courriels) ou
 * un élément ignoré n'est pas un échec.
 */
import type { EmailDrainResult } from '../../src/server/services/email-outbox';
import type { JobOutcome } from './job-run';

export function accrualOutcome(result: { posted: number; skipped: number; failed: number }): JobOutcome {
  return { summary: { posted: result.posted, skipped: result.skipped, failed: result.failed }, failed: result.failed > 0 };
}

/** Rappels et rappels de pointage : même forme de résultat. */
export function reminderOutcome(result: { sent: number; skipped: number; errors: number }): JobOutcome {
  return { summary: { sent: result.sent, skipped: result.skipped, errors: result.errors }, failed: result.errors > 0 };
}

export function emailOutboxOutcome(result: EmailDrainResult): JobOutcome {
  return { summary: { ...result }, failed: result.failed > 0 };
}

export function offboardingOutcome(result: { pending: number; ok: number; failed: number }): JobOutcome {
  return { summary: { pending: result.pending, ok: result.ok, failed: result.failed }, failed: result.failed > 0 };
}
