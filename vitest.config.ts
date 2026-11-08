import { defineConfig } from 'vitest/config';
import path from 'node:path';
import { assertDestructiveDevelopmentDatabase } from './src/server/domain/database-target';

if (process.env.DATABASE_URL) {
  assertDestructiveDevelopmentDatabase(
    process.env.DATABASE_URL,
    process.env.TEMPO_ENV,
  );
}

export default defineConfig({
  resolve: {
    alias: {
      '@': path.resolve(__dirname, 'src'),
    },
  },
  test: {
    include: ['tests/unit/**/*.test.ts', 'tests/integration/**/*.test.ts'],
    environment: 'node',
    // Les fichiers d’intégration partagent volontairement la même base locale.
    // Les exécuter en parallèle crée des conflits SERIALIZABLE artificiels et
    // rend les invariants comptables non déterministes.
    fileParallelism: false,
  },
});
