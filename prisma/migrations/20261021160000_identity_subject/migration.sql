-- Autorité d'identité commune DEV/PROD : magasin dédié des identités partagées.
-- Aucune donnée métier (solde, congé, équipe, droit) n'y est stockée : uniquement
-- l'identifiant, l'empreinte du mot de passe et l'état/version de révocation.
-- `User.identitySubjectId` (déjà présent) relie la ligne locale à ce sujet.
-- Additif : aucune donnée existante modifiée.

CREATE TABLE "IdentitySubject" (
  "id"                TEXT NOT NULL,
  "email"             TEXT NOT NULL,
  "passwordHash"      TEXT,
  "status"            TEXT NOT NULL DEFAULT 'ACTIVE',
  "version"           INTEGER NOT NULL DEFAULT 1,
  "passwordChangedAt" TIMESTAMP(3),
  "createdAt"         TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"         TIMESTAMP(3) NOT NULL,

  CONSTRAINT "IdentitySubject_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "IdentitySubject_email_key" ON "IdentitySubject"("email");
CREATE INDEX "IdentitySubject_status_idx" ON "IdentitySubject"("status");
