-- AlterEnum
-- Sortie du compte clôturé vers l'exercice suivant. Migration isolée : une
-- valeur d'enum ajoutée ne peut pas être utilisée dans la même transaction.
ALTER TYPE "BalanceTransactionType" ADD VALUE 'CARRYOVER_OUT';
