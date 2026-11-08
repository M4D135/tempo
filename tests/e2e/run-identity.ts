// Identités E2E sans effet de bord : identifiant de run (nommage des bases)
// et identifiant d'invocation (preuve de propriété, généré une seule fois par
// processus Playwright et hérité par les enfants).
import { randomBytes } from 'node:crypto';

export const E2E_RUN_ID_PATTERN = /^[a-z0-9]{6,24}$/;
export const E2E_INVOCATION_ID_PATTERN = /^[a-f0-9]{32}$/;

export class E2eRunIdError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'E2eRunIdError';
  }
}

export function normalizeRunId(value: string): string {
  const normalized = value.trim().toLowerCase();
  if (!E2E_RUN_ID_PATTERN.test(normalized)) {
    throw new E2eRunIdError(
      'Identifiant de run E2E invalide : 6 à 24 caractères alphanumériques attendus.',
    );
  }
  return normalized;
}

export function normalizeInvocationId(value: string): string {
  const normalized = value.trim().toLowerCase();
  if (!E2E_INVOCATION_ID_PATTERN.test(normalized)) {
    throw new E2eRunIdError(
      'Identifiant d’invocation E2E invalide : 32 caractères hexadécimaux attendus.',
    );
  }
  return normalized;
}

export function newRunId(): string {
  return randomBytes(4).toString('hex');
}

// 128 bits : deux invocations ne peuvent pas revendiquer les mêmes manifestes,
// même si E2E_RUN_ID est fourni et réutilisé.
export function newInvocationId(): string {
  return randomBytes(16).toString('hex');
}
