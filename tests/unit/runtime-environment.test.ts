import { describe, expect, it } from 'vitest';
import {
  ENVIRONMENT_SWITCH_ENDPOINTS,
  parseRuntimeEnvironment,
} from '@/lib/runtime-environment';

describe('environnement d’exécution Tempo', () => {
  it('normalise uniquement dev et prod', () => {
    expect(parseRuntimeEnvironment(undefined)).toBe('dev');
    expect(parseRuntimeEnvironment(' DEV ')).toBe('dev');
    expect(parseRuntimeEnvironment('Prod')).toBe('prod');
    expect(parseRuntimeEnvironment('staging')).toBe('staging');
    expect(parseRuntimeEnvironment(' STAGING ')).toBe('staging');
    expect(() => parseRuntimeEnvironment('demo')).toThrow(/prod.*dev.*staging|staging/i);
  });

  it('expose deux endpoints de bascule exacts et non paramétrables', () => {
    expect(ENVIRONMENT_SWITCH_ENDPOINTS).toEqual({
      prod: '/__tempo/environment/prod',
      dev: '/__tempo/environment/dev',
      staging: '/__tempo/environment/staging',
    });
  });
});
