-- Événements collectifs d'activité, récurrents et exprimés uniquement en
-- dates civiles. Les types et délais de rappel sont des données du tenant :
-- aucune catégorie métier n'est figée dans le code applicatif.
CREATE TYPE "TeamEventRecurrence" AS ENUM (
  'NONE',
  'WEEKLY',
  'MONTHLY',
  'YEARLY'
);

CREATE TABLE "TeamEventType" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "label" TEXT NOT NULL,
  "emoji" TEXT NOT NULL DEFAULT '📅',
  "color" TEXT NOT NULL DEFAULT '#5B5BD6',
  "active" BOOLEAN NOT NULL DEFAULT TRUE,
  "sortOrder" INTEGER NOT NULL DEFAULT 100,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "TeamEventType_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "TeamEventReminderOption" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "daysBefore" INTEGER NOT NULL,
  "label" TEXT NOT NULL,
  "active" BOOLEAN NOT NULL DEFAULT TRUE,
  "sortOrder" INTEGER NOT NULL DEFAULT 100,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "TeamEventReminderOption_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "TeamEventReminderOption_days_check"
    CHECK ("daysBefore" BETWEEN 0 AND 366)
);

CREATE UNIQUE INDEX "TeamEventType_organizationId_label_key"
ON "TeamEventType"("organizationId", "label");

CREATE INDEX "TeamEventType_organizationId_active_sortOrder_idx"
ON "TeamEventType"("organizationId", "active", "sortOrder");

CREATE UNIQUE INDEX "TeamEventReminderOption_organizationId_daysBefore_key"
ON "TeamEventReminderOption"("organizationId", "daysBefore");

CREATE INDEX "TeamEventReminderOption_organizationId_active_sortOrder_idx"
ON "TeamEventReminderOption"("organizationId", "active", "sortOrder");

ALTER TABLE "TeamEventType"
ADD CONSTRAINT "TeamEventType_organizationId_fkey"
FOREIGN KEY ("organizationId") REFERENCES "Organization"("id")
ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "TeamEventReminderOption"
ADD CONSTRAINT "TeamEventReminderOption_organizationId_fkey"
FOREIGN KEY ("organizationId") REFERENCES "Organization"("id")
ON DELETE CASCADE ON UPDATE CASCADE;

-- Valeurs de départ génériques et modifiables. ON CONFLICT rend le backfill
-- idempotent pour toutes les organisations déjà présentes.
INSERT INTO "TeamEventType" (
  "id", "organizationId", "label", "emoji", "color",
  "active", "sortOrder", "createdAt", "updatedAt"
)
SELECT
  CONCAT('event_type_', MD5(org.id || ':default')),
  org.id,
  'Événement d’équipe',
  '📅',
  '#5B5BD6',
  TRUE,
  100,
  CURRENT_TIMESTAMP,
  CURRENT_TIMESTAMP
FROM "Organization" org
ON CONFLICT ("organizationId", "label") DO NOTHING;

INSERT INTO "TeamEventReminderOption" (
  "id", "organizationId", "daysBefore", "label",
  "active", "sortOrder", "createdAt", "updatedAt"
)
SELECT
  CONCAT('event_reminder_', MD5(org.id || ':' || defaults.days::text)),
  org.id,
  defaults.days,
  defaults.label,
  TRUE,
  defaults.position,
  CURRENT_TIMESTAMP,
  CURRENT_TIMESTAMP
FROM "Organization" org
CROSS JOIN (
  VALUES
    (0, 'Le jour même', 10),
    (1, '1 jour avant', 20),
    (2, '2 jours avant', 30),
    (7, '1 semaine avant', 40),
    (14, '2 semaines avant', 50)
) AS defaults(days, label, position)
ON CONFLICT ("organizationId", "daysBefore") DO NOTHING;

CREATE TABLE "TeamEvent" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "teamId" TEXT NOT NULL,
  "createdById" TEXT NOT NULL,
  "eventTypeId" TEXT NOT NULL,
  "reminderOptionId" TEXT,
  "title" TEXT NOT NULL,
  "description" TEXT,
  "startDate" TEXT NOT NULL,
  "endDate" TEXT NOT NULL,
  "startPart" "DayPart" NOT NULL DEFAULT 'FULL',
  "endPart" "DayPart" NOT NULL DEFAULT 'FULL',
  "recurrence" "TeamEventRecurrence" NOT NULL DEFAULT 'NONE',
  "recurrenceInterval" INTEGER NOT NULL DEFAULT 1,
  "recurrenceUntil" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "TeamEvent_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "TeamEvent_recurrence_interval_check"
    CHECK ("recurrenceInterval" BETWEEN 1 AND 12),
  CONSTRAINT "TeamEvent_date_format_check"
    CHECK (
      "startDate" ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
      AND "endDate" ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
      AND (
        "recurrenceUntil" IS NULL
        OR "recurrenceUntil" ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
      )
    ),
  CONSTRAINT "TeamEvent_date_range_check"
    CHECK (
      "startDate" <= "endDate"
      AND ("recurrenceUntil" IS NULL OR "recurrenceUntil" >= "startDate")
    ),
  CONSTRAINT "TeamEvent_day_parts_check"
    CHECK (
      (
        "startDate" = "endDate"
        AND "startPart" = "endPart"
      )
      OR (
        "startDate" < "endDate"
        AND "startPart" <> 'MORNING'
        AND "endPart" <> 'AFTERNOON'
      )
    )
);

CREATE INDEX "TeamEvent_organizationId_startDate_endDate_idx"
ON "TeamEvent"("organizationId", "startDate", "endDate");

CREATE INDEX "TeamEvent_organizationId_reminderOptionId_recurrence_startDate_idx"
ON "TeamEvent"("organizationId", "reminderOptionId", "recurrence", "startDate");

CREATE INDEX "TeamEvent_teamId_startDate_idx"
ON "TeamEvent"("teamId", "startDate");

CREATE INDEX "TeamEvent_eventTypeId_idx"
ON "TeamEvent"("eventTypeId");

ALTER TABLE "TeamEvent"
ADD CONSTRAINT "TeamEvent_organizationId_fkey"
FOREIGN KEY ("organizationId") REFERENCES "Organization"("id")
ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "TeamEvent"
ADD CONSTRAINT "TeamEvent_teamId_fkey"
FOREIGN KEY ("teamId") REFERENCES "Team"("id")
ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "TeamEvent"
ADD CONSTRAINT "TeamEvent_createdById_fkey"
FOREIGN KEY ("createdById") REFERENCES "User"("id")
ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "TeamEvent"
ADD CONSTRAINT "TeamEvent_eventTypeId_fkey"
FOREIGN KEY ("eventTypeId") REFERENCES "TeamEventType"("id")
ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "TeamEvent"
ADD CONSTRAINT "TeamEvent_reminderOptionId_fkey"
FOREIGN KEY ("reminderOptionId") REFERENCES "TeamEventReminderOption"("id")
ON DELETE SET NULL ON UPDATE CASCADE;

-- La gestion d'événements relève de la responsabilité opérationnelle.
UPDATE "AclRole"
SET
  "permissions" = (
    SELECT COALESCE(JSONB_AGG(DISTINCT permission), '[]'::jsonb)
    FROM JSONB_ARRAY_ELEMENTS(
      "AclRole"."permissions"
      || '["calendar.event.manage.team"]'::jsonb
    ) AS permission
  ),
  "updatedAt" = CURRENT_TIMESTAMP
WHERE "isSystem" = TRUE
  AND "sortOrder" = 100;

-- God mode tenant : Administration reçoit tout le catalogue courant. L'union
-- préserve aussi les permissions personnalisées éventuellement ajoutées.
UPDATE "AclRole"
SET
  "permissions" = (
    SELECT COALESCE(JSONB_AGG(DISTINCT permission), '[]'::jsonb)
    FROM JSONB_ARRAY_ELEMENTS(
      "AclRole"."permissions"
      || '[
        "request.create.self",
        "request.edit.self",
        "request.view.self",
        "request.view.team",
        "request.view.all",
        "request.approve.team",
        "request.approve.any",
        "request.cancel.any",
        "request.record.team",
        "balance.view.self",
        "balance.view.team",
        "balance.adjust",
        "balance.allocate",
        "balance.adjustment.request.self",
        "balance.adjustment.approve.team",
        "user.manage",
        "role.manage",
        "team.manage",
        "coverage.rule.manage.assigned",
        "type.manage",
        "policy.manage",
        "holiday.manage",
        "period.manage",
        "skill.manage",
        "account.manage",
        "export.all",
        "audit.view",
        "calendar.view.team",
        "calendar.view.all",
        "calendar.event.manage.team",
        "calendar.event.manage.all",
        "calendar.event.config",
        "message.send",
        "delegation.manage.self",
        "leaveperiod.manage",
        "accrual.manage",
        "projection.view.self",
        "projection.view.team"
      ]'::jsonb
    ) AS permission
  ),
  "updatedAt" = CURRENT_TIMESTAMP
WHERE "isSystem" = TRUE
  AND "sortOrder" = 0;

-- Manager configure ses événements assignés, jamais le catalogue global ni
-- les événements d'une autre équipe.
UPDATE "AclRole"
SET
  "permissions" = "permissions"
    - 'calendar.event.config'
    - 'calendar.event.manage.all',
  "updatedAt" = CURRENT_TIMESTAMP
WHERE "isSystem" = TRUE
  AND "sortOrder" = 100;
