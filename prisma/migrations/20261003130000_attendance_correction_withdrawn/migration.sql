-- Constat P5 : l'auteur peut retirer une proposition de correction en attente.
-- Migration additive : nouvelle valeur d'énumération, aucune donnée modifiée.
ALTER TYPE "AttendanceCorrectionStatus" ADD VALUE IF NOT EXISTS 'WITHDRAWN';
