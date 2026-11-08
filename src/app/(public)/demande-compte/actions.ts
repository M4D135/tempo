'use server';

import { z } from 'zod';
import { db } from '@/server/db';
import { checkRateLimit, clientIp } from '@/server/auth';
import { getOrganization } from '@/server/services/context';
import { notify } from '@/server/services/notify';
import { audit } from '@/server/services/audit';
import { DomainError } from '@/server/services/errors';
import { permissionArrayContains } from '@/server/acl/json-filter';

const schema = z.object({
  workspace: z.string().trim().toLowerCase().max(64, 'Code espace trop long.').optional(),
  firstName: z.string().trim().min(1, 'Prénom requis.').max(80),
  lastName: z.string().trim().min(1, 'Nom requis.').max(80),
  email: z.string().trim().toLowerCase().email('Adresse email invalide.').max(200),
  message: z.string().trim().max(1000).optional(),
});

export interface AccountRequestState {
  ok?: boolean;
  error?: string;
}

export async function requestAccountAction(
  _prev: AccountRequestState,
  formData: FormData,
): Promise<AccountRequestState> {
  const ip = await clientIp();
  if (!checkRateLimit(`account-request:${ip}`)) {
    return { error: 'Trop de demandes depuis cette adresse. Réessayez plus tard.' };
  }

  const parsed = schema.safeParse({
    workspace: formData.get('workspace') || undefined,
    firstName: formData.get('firstName'),
    lastName: formData.get('lastName'),
    email: formData.get('email'),
    message: formData.get('message') || undefined,
  });
  if (!parsed.success) {
    return { error: parsed.error.issues[0]?.message ?? 'Saisie invalide.' };
  }
  const { workspace, email, firstName, lastName, message } = parsed.data;

  let org;
  try {
    org = await getOrganization(workspace);
  } catch (error) {
    if (error instanceof DomainError) return { error: error.message };
    throw error;
  }
  // Réponse identique que le compte ou la demande existe déjà ou non :
  // on ne divulgue pas qui a un compte.
  const existingUser = await db.user.findUnique({ where: { email } });
  const existingRequest = await db.accountRequest.findFirst({
    where: { organizationId: org.id, email, status: 'PENDING' },
  });
  if (!existingUser && !existingRequest) {
    const request = await db.accountRequest.create({
      data: { organizationId: org.id, email, firstName, lastName, message: message ?? null },
    });
    // Notifications hors du chemin de réponse : latence identique que
    // l'email soit connu ou non (anti-énumération).
    void db.user
      .findMany({
        where: {
          organizationId: org.id,
          status: 'ACTIVE',
          OR: [
            { isSuperAdmin: true },
            {
              roleAssignments: {
                some: {
                  role: {
                    organizationId: org.id,
                    permissions: {
                      array_contains: permissionArrayContains('account.manage'),
                    },
                  },
                },
              },
            },
          ],
        },
      })
      .then((admins) =>
        Promise.all(
          admins.map((admin) =>
            notify({
              userId: admin.id,
              type: 'account_request',
              title: 'Nouvelle demande de compte',
              body: `${firstName} ${lastName} (${email}) demande un accès à Tempo.`,
              actionUrl: '/admin/comptes',
              sourceKey: `account-request:${request.id}`,
            }),
          ),
        ),
      )
      .catch(() => {});
    await audit({
      organizationId: org.id,
      action: 'account_request.create',
      subjectType: 'account_request',
      subjectId: request.id,
      data: { email },
    });
  }

  return { ok: true };
}
