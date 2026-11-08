-- tempo:migration-destructive Reviewed: eight non-unique indexes covered by existing leftmost prefixes; no data or constraint removed.
BEGIN;
SET LOCAL lock_timeout = '2s';
DROP INDEX public."AclRole_organizationId_idx";
DROP INDEX public."CloseoutRun_organizationId_idx";
DROP INDEX public."LeaveBalanceAccount_userId_idx";
DROP INDEX public."LeavePolicy_leaveTypeId_idx";
DROP INDEX public."Site_organizationId_idx";
DROP INDEX public."User_organizationId_idx";
DROP INDEX public."UserAclRole_userId_idx";
DROP INDEX public."UserPermissionOverride_userId_idx";
COMMIT;
