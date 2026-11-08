-- Bandeau « message du jour » : catalogue tenant-global, contenus d'équipe et
-- configuration strictement propre à chaque équipe.
CREATE TYPE "DailyMessageMode" AS ENUM ('DAILY_RANDOM', 'MANUAL');

CREATE TABLE "DailyMessage" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "teamId" TEXT,
  "text" TEXT NOT NULL,
  "origin" TEXT,
  "culture" TEXT,
  "country" TEXT,
  "theme" TEXT NOT NULL,
  "tone" TEXT NOT NULL,
  "mature" BOOLEAN NOT NULL DEFAULT FALSE,
  "active" BOOLEAN NOT NULL DEFAULT TRUE,
  "author" TEXT,
  "source" TEXT,
  "createdById" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "DailyMessage_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "DailyMessage_text_check"
    CHECK (CHAR_LENGTH(BTRIM("text")) BETWEEN 1 AND 500),
  CONSTRAINT "DailyMessage_theme_check"
    CHECK (CHAR_LENGTH(BTRIM("theme")) BETWEEN 1 AND 80),
  CONSTRAINT "DailyMessage_tone_check"
    CHECK (CHAR_LENGTH(BTRIM("tone")) BETWEEN 1 AND 80)
);

CREATE TABLE "DailyMessageConfig" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "teamId" TEXT NOT NULL,
  "enabled" BOOLEAN NOT NULL DEFAULT TRUE,
  "label" TEXT NOT NULL DEFAULT 'Message du jour',
  "mode" "DailyMessageMode" NOT NULL DEFAULT 'DAILY_RANDOM',
  "allowMature" BOOLEAN NOT NULL DEFAULT FALSE,
  "filterThemes" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  "filterTones" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  "filterOrigins" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  "filterCultures" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  "filterCountries" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  "manualMessageId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "DailyMessageConfig_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "DailyMessageConfig_label_check"
    CHECK (CHAR_LENGTH(BTRIM("label")) BETWEEN 1 AND 80)
);

CREATE INDEX "DailyMessage_organizationId_active_theme_tone_idx"
ON "DailyMessage"("organizationId", "active", "theme", "tone");

CREATE INDEX "DailyMessage_teamId_active_idx"
ON "DailyMessage"("teamId", "active");

CREATE UNIQUE INDEX "DailyMessageConfig_teamId_key"
ON "DailyMessageConfig"("teamId");

CREATE INDEX "DailyMessageConfig_organizationId_idx"
ON "DailyMessageConfig"("organizationId");

CREATE INDEX "DailyMessageConfig_manualMessageId_idx"
ON "DailyMessageConfig"("manualMessageId");

ALTER TABLE "DailyMessage"
ADD CONSTRAINT "DailyMessage_organizationId_fkey"
FOREIGN KEY ("organizationId") REFERENCES "Organization"("id")
ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "DailyMessage"
ADD CONSTRAINT "DailyMessage_teamId_fkey"
FOREIGN KEY ("teamId") REFERENCES "Team"("id")
ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "DailyMessage"
ADD CONSTRAINT "DailyMessage_createdById_fkey"
FOREIGN KEY ("createdById") REFERENCES "User"("id")
ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "DailyMessageConfig"
ADD CONSTRAINT "DailyMessageConfig_organizationId_fkey"
FOREIGN KEY ("organizationId") REFERENCES "Organization"("id")
ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "DailyMessageConfig"
ADD CONSTRAINT "DailyMessageConfig_teamId_fkey"
FOREIGN KEY ("teamId") REFERENCES "Team"("id")
ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "DailyMessageConfig"
ADD CONSTRAINT "DailyMessageConfig_manualMessageId_fkey"
FOREIGN KEY ("manualMessageId") REFERENCES "DailyMessage"("id")
ON DELETE SET NULL ON UPDATE CASCADE;

-- Petit socle librement modifiable : sagesse traditionnelle et humour original.
-- Il ne vise pas l'exhaustivité ; l'interface est conçue pour un grand catalogue.
INSERT INTO "DailyMessage" (
  "id", "organizationId", "text", "origin", "culture", "country",
  "theme", "tone", "mature", "active", "author", "source",
  "createdAt", "updatedAt"
)
SELECT
  CONCAT('daily_message_', MD5(org.id || ':' || seed.position::text)),
  org.id,
  seed.text,
  seed.origin,
  seed.culture,
  seed.country,
  seed.theme,
  seed.tone,
  seed.mature,
  TRUE,
  seed.author,
  seed.source,
  CURRENT_TIMESTAMP,
  CURRENT_TIMESTAMP
FROM "Organization" org
CROSS JOIN (
  VALUES
    (1, 'Petit à petit, l’oiseau fait son nid.', 'Proverbe traditionnel', 'Francophone', 'France', 'Persévérance', 'Sagesse', FALSE, NULL, 'Tradition orale'),
    (2, 'Après la pluie, le beau temps.', 'Proverbe traditionnel', 'Francophone', 'France', 'Optimisme', 'Sagesse', FALSE, NULL, 'Tradition orale'),
    (3, 'Même les singes tombent des arbres.', 'Proverbe traditionnel', 'Japonaise', 'Japon', 'Humilité', 'Sagesse', FALSE, NULL, 'Tradition orale'),
    (4, 'Un voyage de mille lieues commence par un premier pas.', 'Proverbe traditionnel', 'Chinoise', 'Chine', 'Élan', 'Sagesse', FALSE, NULL, 'Tradition orale'),
    (5, 'Tous ont une langue, peu ont des oreilles.', 'Proverbe bamiléké', 'Bamiléké', 'Cameroun', 'Écoute', 'Sagesse', FALSE, NULL, 'Tradition orale'),
    (6, 'La réunion aurait pu être un e-mail. L’apéro, beaucoup moins.', 'Création originale', 'Bureau', NULL, 'Équipe', 'Humour', FALSE, 'Tempo', 'Création originale'),
    (7, 'Le café ne résout pas tout. Mais il rend le diagnostic plus poli.', 'Création originale', 'Bureau', NULL, 'Quotidien', 'Humour', FALSE, 'Tempo', 'Création originale'),
    (8, 'Le télétravail prouve qu’on peut être impeccable en chemise. Pour le reste, le dossier est classé confidentiel.', 'Création originale', 'Bureau', NULL, 'Télétravail', 'Humour adulte', TRUE, 'Tempo', 'Création originale')
) AS seed(position, text, origin, culture, country, theme, tone, mature, author, source);

INSERT INTO "DailyMessageConfig" (
  "id", "organizationId", "teamId", "createdAt", "updatedAt"
)
SELECT
  CONCAT('daily_message_config_', MD5(team.id)),
  team."organizationId",
  team.id,
  CURRENT_TIMESTAMP,
  CURRENT_TIMESTAMP
FROM "Team" team
ON CONFLICT ("teamId") DO NOTHING;

-- Le grade Manager pilote uniquement les équipes dont il est responsable.
UPDATE "AclRole"
SET
  "permissions" = (
    SELECT COALESCE(JSONB_AGG(DISTINCT permission), '[]'::jsonb)
    FROM JSONB_ARRAY_ELEMENTS(
      "AclRole"."permissions"
      || '["daily-message.manage.team"]'::jsonb
    ) AS permission
  ),
  "updatedAt" = CURRENT_TIMESTAMP
WHERE "isSystem" = TRUE
  AND "sortOrder" = 100;

-- L'administration est un god mode tenant et peut donc piloter toutes les
-- équipes, tout en restant bornée à son organisation.
UPDATE "AclRole"
SET
  "permissions" = (
    SELECT COALESCE(JSONB_AGG(DISTINCT permission), '[]'::jsonb)
    FROM JSONB_ARRAY_ELEMENTS(
      "AclRole"."permissions"
      || '[
        "daily-message.manage.team",
        "daily-message.manage.all"
      ]'::jsonb
    ) AS permission
  ),
  "updatedAt" = CURRENT_TIMESTAMP
WHERE "isSystem" = TRUE
  AND "sortOrder" = 0;
