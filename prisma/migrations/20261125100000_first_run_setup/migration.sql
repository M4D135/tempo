-- Première installation : porte posée par l'exploitant sur une instance vierge,
-- refermée par la création du premier compte administrateur. Table vide à la
-- migration : aucune instance existante n'est armée, aucun compte n'est créé.
CREATE TABLE "FirstRunSetup" (
    "id" TEXT NOT NULL,
    "codeHash" TEXT NOT NULL,
    "organizationSlug" TEXT NOT NULL,
    "armedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMP(3),

    CONSTRAINT "FirstRunSetup_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "FirstRunSetup_singleton" CHECK ("id" = 'instance'),
    CONSTRAINT "FirstRunSetup_code_hash" CHECK ("codeHash" ~ '^[a-f0-9]{64}$'),
    CONSTRAINT "FirstRunSetup_slug" CHECK ("organizationSlug" ~ '^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$')
);
