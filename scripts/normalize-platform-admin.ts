/**
 * Normalise explicitement le compte fondateur après l'ancienne migration ACL
 * qui pouvait promouvoir les administrateurs tenant.
 *
 * Requiert TEMPO_PLATFORM_ADMIN_EMAIL. Aucun choix implicite n'est autorisé.
 */
import 'dotenv/config';
import { db } from '../src/server/db';
import { audit } from '../src/server/services/audit';
import { confirmWriteTarget } from './lib/write-target';

async function main() {
  confirmWriteTarget('TEMPO_CONFIRM_PLATFORM_ADMIN');
  const email = process.env.TEMPO_PLATFORM_ADMIN_EMAIL?.trim().toLowerCase();
  if (!email) {
    throw new Error('TEMPO_PLATFORM_ADMIN_EMAIL est requis.');
  }

  const founder = await db.user.findUnique({
    where: { email },
    select: { id: true, organizationId: true, status: true },
  });
  if (!founder || founder.status !== 'ACTIVE') {
    throw new Error('Le compte plateforme explicite est introuvable ou inactif.');
  }

  const result = await db.$transaction(async (tx) => {
    const demoted = await tx.user.updateMany({
      where: {
        isSuperAdmin: true,
        id: { not: founder.id },
      },
      data: { isSuperAdmin: false },
    });
    await tx.user.update({
      where: { id: founder.id },
      data: { isSuperAdmin: true },
    });
    await audit({
      organizationId: founder.organizationId,
      actorId: founder.id,
      action: 'platform.super_admin.normalize',
      subjectType: 'user',
      subjectId: founder.id,
      data: { demotedCount: demoted.count },
    }, tx);
    return demoted.count;
  });

  console.log(`Compte plateforme normalisé : ${email}; ${result} ancien(s) flag(s) retiré(s).`);
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  })
  .finally(() => db.$disconnect());
