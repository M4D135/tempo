export type TempoEnvironment = 'dev' | 'prod' | 'staging';

const LOCAL_DATABASE_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

export class DatabaseTargetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DatabaseTargetError';
  }
}

export function tempoEnvironment(value: string | undefined): TempoEnvironment {
  const normalized = value?.trim().toLowerCase() || 'dev';
  if (normalized !== 'dev' && normalized !== 'prod' && normalized !== 'staging') {
    throw new DatabaseTargetError('TEMPO_ENV doit valoir « dev », « prod » ou « staging ».');
  }
  return normalized;
}

export function databaseTarget(databaseUrl: string): {
  hostname: string;
  databaseName: string;
} {
  let parsed: URL;
  try {
    parsed = new URL(databaseUrl);
  } catch {
    throw new DatabaseTargetError('DATABASE_URL est invalide.');
  }
  if (parsed.protocol !== 'postgresql:' && parsed.protocol !== 'postgres:') {
    throw new DatabaseTargetError('DATABASE_URL doit cibler PostgreSQL.');
  }
  const databaseName = decodeURIComponent(parsed.pathname.replace(/^\/+/, ''));
  if (!databaseName) {
    throw new DatabaseTargetError('DATABASE_URL doit contenir un nom de base.');
  }
  return {
    hostname: parsed.hostname.replace(/^\[|\]$/g, ''),
    databaseName,
  };
}

export function assertEnvironmentDatabase(
  databaseUrl: string,
  environmentValue: string | undefined,
): TempoEnvironment {
  const environment = tempoEnvironment(environmentValue);
  const { databaseName } = databaseTarget(databaseUrl);
  const isDevelopmentName =
    databaseName === 'tempo'
    || databaseName === 'tempo_dev'
    || databaseName.endsWith('_test');
  if (environment === 'dev' && !isDevelopmentName) {
    throw new DatabaseTargetError(
      'Cible refusée : TEMPO_ENV=dev exige tempo, tempo_dev ou *_test.',
    );
  }
  if (environment === 'staging' && databaseName !== 'tempo_staging') {
    throw new DatabaseTargetError(
      'Cible refusée : TEMPO_ENV=staging exige la base tempo_staging.',
    );
  }
  if (environment === 'prod' && databaseName !== 'tempo_prod') {
    throw new DatabaseTargetError(
      'Cible refusée : TEMPO_ENV=prod exige la base tempo_prod.',
    );
  }
  return environment;
}

export function assertDestructiveDevelopmentDatabase(
  databaseUrl: string,
  environmentValue: string | undefined,
): void {
  const environment = assertEnvironmentDatabase(databaseUrl, environmentValue);
  const { hostname } = databaseTarget(databaseUrl);
  if (
    (environment !== 'dev' && environment !== 'staging')
    || !LOCAL_DATABASE_HOSTS.has(hostname)
  ) {
    throw new DatabaseTargetError(
      'Seed destructif refusé : cible dev locale tempo, tempo_dev ou *_test requise.',
    );
  }
}
