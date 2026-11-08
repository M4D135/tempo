-- Autorité d'identité commune DEV/PROD : la ligne locale porte un sujet stable
-- partagé et la source des identifiants. Les empreintes peuvent vivre dans le
-- magasin commun de l'hôte (identitySource='shared', passwordHash NULL) ; les
-- données métier et les ACL restent rattachées à cette ligne, donc isolées par
-- environnement et par organisation.
--
-- Additif : aucune donnée existante modifiée, aucune colonne retirée. Les
-- comptes déjà présents restent 'local' et continuent de se connecter comme
-- avant ; le rattachement est une migration explicite (voir runbook).
-- DDL aligné sur prisma/schema.prisma (index unique non partiel, colonne NOT NULL
-- avec défaut) pour qu'un futur `migrate dev` ne voie aucune dérive.

ALTER TABLE "User" ADD COLUMN          "identitySubjectId" TEXT;
ALTER TABLE "User" ADD COLUMN          "identitySource" TEXT NOT NULL DEFAULT 'local';

CREATE UNIQUE INDEX "User_identitySubjectId_key" ON "User"("identitySubjectId");
