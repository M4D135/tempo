// Import du catalogue de dictons/blagues dans les messages du jour.
//
// Usage (dev) :
//   set -a; . ~/apps/tempo/shared/env.dev; set +a
//   TEMPO_ENV=dev pnpm tsx scripts/import-dictions.ts
// Usage (prod) : TEMPO_ENV=prod + env.prod, avec confirmation explicite.
//
// Idempotent par empreinte du texte : relancer n'ajoute aucun doublon.
// Les entrées importées sont communes à l'organisation (teamId null).

import { createHash } from 'node:crypto';
import { db } from '../src/server/db';
import { assertDestructiveDevelopmentDatabase } from '../src/server/domain/database-target';
import { CATALOGUE_DICTIONS } from '../prisma/catalogue-dictions';

async function main(): Promise<void> {
  const env = process.env.TEMPO_ENV;
  const databaseUrl = process.env.DATABASE_URL;
  if (!env || !databaseUrl) {
    throw new Error('TEMPO_ENV et DATABASE_URL sont indispensables.');
  }
  if (env === 'dev') {
    assertDestructiveDevelopmentDatabase(databaseUrl, env);
  } else if (env !== 'prod' || process.env.TEMPO_CONFIRM_DICTIONS !== 'prod') {
    throw new Error('En production : TEMPO_CONFIRM_DICTIONS=prod requis.');
  }

  const organization = await db.organization.findFirst({
    select: { id: true, name: true },
  });
  if (!organization) throw new Error('Aucune organisation : seedez d’abord.');

  const fingerprint = (text: string) =>
    createHash('sha256').update(text.trim().toLowerCase()).digest('hex').slice(0, 24);

  const existing = await db.dailyMessage.findMany({
    where: { organizationId: organization.id, teamId: null },
    select: { text: true },
  });
  const known = new Set(existing.map((message) => fingerprint(message.text)));

  let created = 0;
  let skipped = 0;
  const seen = new Set<string>();
  for (const entry of CATALOGUE_DICTIONS) {
    const text = entry.text.trim();
    if (text.length === 0 || text.length > 500) {
      skipped += 1;
      continue;
    }
    const id = fingerprint(text);
    if (known.has(id) || seen.has(id)) {
      skipped += 1;
      continue;
    }
    seen.add(id);
    await db.dailyMessage.create({
      data: {
        organizationId: organization.id,
        teamId: null,
        text,
        theme: entry.theme.slice(0, 80),
        tone: entry.tone.slice(0, 80),
        origin: (entry.origin || 'Catalogue Tempo').slice(0, 100),
        active: true,
      },
    });
    created += 1;
  }

  console.log(
    `Catalogue importé pour « ${organization.name} » : ${created} message(s) ajouté(s), ` +
    `${skipped} ignoré(s) (doublons ou texte invalide) sur ${CATALOGUE_DICTIONS.length} entrées.`,
  );
}

main()
  .catch((error) => {
    console.error(error);
    process.exit(1);
  })
  .finally(() => db.$disconnect());
