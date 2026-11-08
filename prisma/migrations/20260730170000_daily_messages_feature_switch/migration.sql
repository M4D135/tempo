-- Interrupteur tenant du module Message du jour. Le défaut FALSE est
-- volontairement fail-closed pour les organisations existantes et futures.
-- Aucun message ni réglage d'équipe n'est supprimé : une réactivation restitue
-- le catalogue et les sélections tels quels.
ALTER TABLE "Organization"
ADD COLUMN "dailyMessagesEnabled" BOOLEAN NOT NULL DEFAULT FALSE;
