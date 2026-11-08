-- Révocation versionnée des sessions partagées. La session mémorise la version
-- du sujet partagée connue à la connexion ; si l'autorité renvoie une version
-- supérieure (mot de passe changé, compte désactivé ou supprimé — y compris dans
-- l'AUTRE environnement), la session est révoquée.
--
-- Additif et nullable : les sessions déjà ouvertes avant cette migration restent
-- valides en mode local. En mode partagé, une session sans version est traitée
-- comme périmée (aucun contournement possible).

ALTER TABLE "Session" ADD COLUMN "subjectVersion" INTEGER;
