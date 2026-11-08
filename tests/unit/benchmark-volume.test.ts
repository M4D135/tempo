import { describe, expect, it } from 'vitest';
import { aggregateSamples, assertVolumeTarget, parseVolumeOptions, percentile } from '../../scripts/benchmark-volume';

const TEST_URL = 'postgresql://tempo:secret@127.0.0.1:54330/tempo_volume_test';

describe('mesure de volumétrie : options', () => {
  it('exige un scénario connu et applique les valeurs par défaut', () => {
    expect(parseVolumeOptions(['--scenario', 'small'])).toEqual({ scenario: 'small', repetitions: 7, concurrency: 1, keep: false, purge: null });
    expect(parseVolumeOptions(['--keep', '--concurrency', '3', '--scenario', 'large', '--repetitions', '12']))
      .toEqual({ scenario: 'large', repetitions: 12, concurrency: 3, keep: true, purge: null });
    expect(parseVolumeOptions(['--purge', 'synthetic-volume-small-abc123'])).toMatchObject({ scenario: null, purge: 'synthetic-volume-small-abc123' });
  });

  it.each([
    [[]],
    [['--scenario']],
    [['--scenario', 'huge']],
    [['--scenario', 'small', '--scenario', 'large']],
    [['--scenario', 'small', '--repetitions', '6']],
    [['--scenario', 'small', '--repetitions', '1e3']],
    [['--scenario', 'small', '--concurrency', '2']],
    [['--scenario', 'small', '--concurrency', '30']],
    [['--scenario', 'small', '--purge', 'synthetic-volume-x']],
    [['--purge', 'une-vraie-organisation']],
    [['--purge', 'synthetic-volume-x', '--keep']],
    [['--scenario', 'small', '--force']],
    [['small']],
  ])('refuse %j avec le rappel d’usage', (argv) => {
    expect(() => parseVolumeOptions(argv)).toThrow(/^Usage : benchmark-volume\.ts/);
  });
});

describe('mesure de volumétrie : cible', () => {
  it('accepte une base locale jetable suffixée _test en environnement dev', () => {
    expect(assertVolumeTarget(TEST_URL, 'dev')).toMatchObject({ databaseName: 'tempo_volume_test' });
  });

  it.each([
    [undefined, 'dev'],
    [TEST_URL, undefined],
    [TEST_URL, 'prod'],
    [TEST_URL, 'staging'],
    ['postgresql://tempo:secret@127.0.0.1:54330/tempo', 'dev'],
    ['postgresql://tempo:secret@127.0.0.1:54330/tempo_dev', 'dev'],
    ['postgresql://tempo:secret@127.0.0.1:54330/tempo_prod', 'dev'],
    ['postgresql://tempo:secret@127.0.0.1:54330/tempo_staging', 'dev'],
    ['postgresql://tempo:secret@db.example.org:5432/tempo_volume_test', 'dev'],
  ])('refuse %s en %s sans afficher le mot de passe', (url, environment) => {
    let message = '';
    try { assertVolumeTarget(url, environment); } catch (error) { message = error instanceof Error ? error.message : String(error); }
    expect(message).not.toBe('');
    expect(message).not.toContain('secret');
  });
});

describe('mesure de volumétrie : agrégats', () => {
  it('calcule médiane, p95 et maximum par rang le plus proche', () => {
    const sorted = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20];
    expect(percentile(sorted, 0.5)).toBe(10);
    expect(percentile(sorted, 0.95)).toBe(19);
    expect(percentile(sorted, 1)).toBe(20);
    expect(percentile([42], 0.95)).toBe(42);
    expect(percentile([], 0.5)).toBe(0);
  });

  it('agrège chaque opération séparément, sans dépendre de l’ordre des mesures', () => {
    expect(aggregateSamples([
      { operation: 'b', durationMs: 9, resultSize: 2 },
      { operation: 'a', durationMs: 3.004, resultSize: 5 },
      { operation: 'a', durationMs: 1, resultSize: 7 },
      { operation: 'a', durationMs: 2, resultSize: 6 },
    ])).toEqual({
      a: { calls: 3, medianMs: 2, p95Ms: 3, maxMs: 3, minResultSize: 5, maxResultSize: 7 },
      b: { calls: 1, medianMs: 9, p95Ms: 9, maxMs: 9, minResultSize: 2, maxResultSize: 2 },
    });
  });
});
