import { describe, expect, it } from 'vitest';
import {
  assertDestructiveDevelopmentDatabase,
  assertEnvironmentDatabase,
  databaseTarget,
  DatabaseTargetError,
  tempoEnvironment,
} from '@/server/domain/database-target';

describe('ciblage explicite des bases dev et prod', () => {
  it('utilise dev par défaut et accepte les trois familles de bases de test', () => {
    expect(tempoEnvironment(undefined)).toBe('dev');
    expect(assertEnvironmentDatabase(
      'postgresql://tempo:tempo@127.0.0.1:54329/tempo',
      undefined,
    )).toBe('dev');
    expect(assertEnvironmentDatabase(
      'postgresql://tempo:tempo@localhost:54329/tempo_dev',
      'dev',
    )).toBe('dev');
    expect(assertEnvironmentDatabase(
      'postgresql://tempo:tempo@localhost:54329/tempo_acl_test',
      'dev',
    )).toBe('dev');
  });

  it('borne strictement la production à tempo_prod', () => {
    expect(assertEnvironmentDatabase(
      'postgresql://tempo_prod:secret@127.0.0.1:55440/tempo_prod',
      'prod',
    )).toBe('prod');
    expect(() => assertEnvironmentDatabase(
      'postgresql://tempo:tempo@127.0.0.1:54329/tempo_dev',
      'prod',
    )).toThrow(DatabaseTargetError);
    expect(() => assertEnvironmentDatabase(
      'postgresql://tempo_prod:secret@127.0.0.1:55440/tempo_prod',
      'dev',
    )).toThrow(DatabaseTargetError);
  });

  it('borne strictement le staging à tempo_staging', () => {
    expect(assertEnvironmentDatabase(
      'postgresql://tempo_staging:***@127.0.0.1:55440/tempo_staging',
      'staging',
    )).toBe('staging');
    expect(() => assertEnvironmentDatabase(
      'postgresql://tempo_staging:***@127.0.0.1:55440/tempo_prod',
      'staging',
    )).toThrow(DatabaseTargetError);
    expect(() => assertEnvironmentDatabase(
      'postgresql://tempo_staging:***@127.0.0.1:55440/tempo_staging',
      'prod',
    )).toThrow(DatabaseTargetError);
  });

  it('refuse les environnements, protocoles et noms arbitraires', () => {
    expect(() => tempoEnvironment('demo')).toThrow(DatabaseTargetError);
    expect(() => databaseTarget('mysql://localhost/tempo')).toThrow(
      DatabaseTargetError,
    );
    expect(() => assertEnvironmentDatabase(
      'postgresql://localhost/application',
      'dev',
    )).toThrow(DatabaseTargetError);
  });

  it('autorise un seed destructif uniquement sur une cible dev locale', () => {
    for (const hostname of ['127.0.0.1', 'localhost', '[::1]']) {
      expect(() => assertDestructiveDevelopmentDatabase(
        `postgresql://tempo:tempo@${hostname}:54329/tempo_dev`,
        'dev',
      )).not.toThrow();
    }
    expect(() => assertDestructiveDevelopmentDatabase(
      'postgresql://tempo:tempo@192.168.1.20:54329/tempo_dev',
      'dev',
    )).toThrow(DatabaseTargetError);
    expect(() => assertDestructiveDevelopmentDatabase(
      'postgresql://tempo_prod:secret@127.0.0.1:55440/tempo_prod',
      'prod',
    )).toThrow(DatabaseTargetError);
    expect(() => assertDestructiveDevelopmentDatabase(
      'postgresql://tempo_staging:***@127.0.0.1:55440/tempo_staging',
      'staging',
    )).not.toThrow();
  });
});
