/**
 * Rend à leur auteur les demandes réattribuées par l'ancien offboarding
 * (décision 5 de David, constats L2 et R3 : « rien n'est réparé
 * automatiquement : David décide » ; il a décidé que les absences reviennent
 * à la personne qui les a posées).
 *
 * Usage :
 *   npx tsx scripts/repair-transferred-requests.ts            # simulation
 *   npx tsx scripts/repair-transferred-requests.ts --apply    # écriture
 *
 * Simulation par défaut : rien n'est écrit. Hors base de développement
 * locale, la cible doit être confirmée (TEMPO_CONFIRM_TRANSFER_REPAIR=prod),
 * simulation comprise. Seul le titulaire des demandes couvertes change ; les
 * cas non couverts sont comptés et laissés tels quels. Rejouable sans effet.
 * La sortie ne contient que des comptes : ni nom, ni courriel, ni texte.
 * Procédure complète : docs/maintenance.md.
 */
import 'dotenv/config';
import { db } from '../src/server/db';
import { repairTransferredRequests } from '../src/server/services/transfer-repair';
import { TRANSFER_REPAIR_SKIP_REASONS, type TransferRepairSkipReason } from '../src/server/domain/transfer-repair';
import { confirmWriteTarget } from './lib/write-target';

const USAGE = 'Utilisation : npx tsx scripts/repair-transferred-requests.ts [--apply]';

const SKIP_LABELS: Record<TransferRepairSkipReason, string> = {
  already_reverted: 'déjà rendues à leur auteur',
  origin_not_found: 'personne d’origine introuvable',
  origin_other_organization: 'personne d’origine d’une autre organisation',
  origin_deleted: 'compte de la personne d’origine supprimé',
  holder_changed: 'titulaire changé depuis le transfert',
  ledger_entries: 'liées à des écritures de solde (à traiter à la main)',
  pending_approval: 'pré-validation en attente (à traiter à la main)',
  handover: 'relais enregistré (à traiter à la main)',
};

function parseArgs(args: string[]): { apply: boolean } {
  if (args.some((arg) => arg !== '--apply')) throw new Error(`Option inconnue. ${USAGE}`);
  return { apply: args.includes('--apply') };
}

async function main() {
  // Les options sont vérifiées avant de nommer ou de joindre la base.
  const { apply } = parseArgs(process.argv.slice(2));
  confirmWriteTarget('TEMPO_CONFIRM_TRANSFER_REPAIR');
  console.log(apply
    ? 'Écriture : les demandes couvertes sont rendues à leur auteur.'
    : 'Simulation : aucune donnée ne sera modifiée. Relancez avec --apply pour écrire.');

  const { totals } = await repairTransferredRequests({ apply });
  const skipped = TRANSFER_REPAIR_SKIP_REASONS.reduce((sum, reason) => sum + totals.skipped[reason], 0);
  console.log(`Organisations concernées : ${totals.organizations}.`);
  console.log(`Demandes transférées examinées : ${totals.examined}.`);
  console.log(`Demandes ${apply ? 'rendues' : 'à rendre'} à leur auteur : ${totals.reverted}.`);
  console.log(`Demandes laissées telles quelles : ${skipped}.`);
  for (const reason of TRANSFER_REPAIR_SKIP_REASONS) {
    console.log(`  - ${SKIP_LABELS[reason]} : ${totals.skipped[reason]}`);
  }
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
