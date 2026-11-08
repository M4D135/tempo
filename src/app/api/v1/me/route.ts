import { handleApi } from '@/server/api';
import { requireUser } from '@/server/auth';
import { getRoleAssignments } from '@/server/acl/engine';

export const GET = handleApi(async () => {
  const user = await requireUser();
  const assignments = await getRoleAssignments(user.id);
  return Response.json({
    id: user.id,
    email: user.email,
    firstName: user.firstName,
    lastName: user.lastName,
    displayName: user.displayName,
    birthDate: user.birthDate,
    birthdayVisible: user.birthdayVisible,
    role: user.role,
    roles: assignments.map((assignment) => ({
      id: assignment.role.id,
      name: assignment.role.name,
      system: assignment.role.isSystem,
    })),
    primaryTeamId: user.primaryTeamId,
  });
});
