-- Les commentaires et motifs de pose sont désormais toujours facultatifs.
-- Le champ historique reste présent pour compatibilité avec les anciennes
-- migrations, mais aucune politique active ne doit encore l'exiger.
UPDATE "LeavePolicy"
SET "requireComment" = FALSE
WHERE "requireComment" = TRUE;
