CREATE INDEX "TeamMembership_team_user_dates"
ON "TeamMembership"("teamId", "userId", "startDate", "endDate");
