-- Invariant de confidentialité jusque dans PostgreSQL :
-- un type masqué ou sensible ne peut jamais alimenter l'assistant de pauses.
ALTER TABLE "LeaveType"
ADD CONSTRAINT "LeaveType_countsAsRest_public_check"
CHECK (NOT "countsAsRest" OR "privacyLevel" = 'PUBLIC');
