-- La lecture de tous les calendriers d'équipe devient le réglage par défaut
-- des quatre profils système. Cette migration est volontairement one-shot :
-- les administrateurs peuvent ensuite retirer ce seul droit dans la page
-- Rôles & permissions sans qu'un redéploiement ne l'ajoute à nouveau.
UPDATE "AclRole"
SET
  "permissions" = (
    SELECT COALESCE(JSONB_AGG(DISTINCT permission), '[]'::jsonb)
    FROM JSONB_ARRAY_ELEMENTS(
      "AclRole"."permissions" || '["calendar.view.all"]'::jsonb
    ) AS permission
  ),
  "updatedAt" = CURRENT_TIMESTAMP
WHERE "isSystem" = TRUE
  AND "sortOrder" IN (0, 100, 200, 300);
