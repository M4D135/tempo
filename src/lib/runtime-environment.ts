export type RuntimeEnvironment = 'prod' | 'dev' | 'staging';

export const ENVIRONMENT_SWITCH_ENDPOINTS: Record<RuntimeEnvironment, string> = {
  prod: '/__tempo/environment/prod',
  dev: '/__tempo/environment/dev',
  staging: '/__tempo/environment/staging',
};

export function parseRuntimeEnvironment(value: string | undefined): RuntimeEnvironment {
  const normalized = value?.trim().toLowerCase() || 'dev';
  if (normalized !== 'prod' && normalized !== 'dev' && normalized !== 'staging') {
    throw new Error('TEMPO_ENV doit valoir « prod », « dev » ou « staging ».');
  }
  return normalized;
}
