import 'dotenv/config';
import { db } from '../src/server/db';
import { applyAccrualCatchup, previewAccrualCatchup } from '../src/server/services/accrual-catchup';
import { DomainError } from '../src/server/services/errors';
import { parseAccrualCatchupOptions } from './accrual-catchup-options';

async function main() {
  const options = parseAccrualCatchupOptions(process.argv.slice(2));
  const actor = await db.user.findFirst({ where: { id: options.actorId, organizationId: options.organizationId, status: 'ACTIVE', deletedAt: null } });
  if (!actor) throw new DomainError('invalid_actor', 'Administrateur actif introuvable dans cette organisation.');
  const result = options.apply ? await applyAccrualCatchup(actor, options.input, options.approval) : await previewAccrualCatchup(actor, options.input);
  console.log(JSON.stringify({ mode: options.apply ? 'apply' : 'dry-run', ...result }, null, 2));
  if ('failed' in result && result.failed > 0) process.exitCode = 1;
}
main().catch((error: unknown) => {
  // Le pilote ne doit jamais exposer la connexion ou le contenu d’une requête.
  console.error(error instanceof DomainError ? error.message : 'Rattrapage interrompu. Vérifiez les options et relancez un aperçu.');
  process.exitCode = 1;
}).finally(() => db.$disconnect());
