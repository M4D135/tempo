import { z } from 'zod';

// Un export ne contient que les identifiants opaques et leur provenance de clone.
// Aucune adresse, nom, empreinte ou donnée métier ne fait partie du format.
const opaque = z.string().min(1).max(200).regex(/^[a-zA-Z0-9_-]+$/);
export const devIdentityMappingSchema = z.object({
  format: z.literal('tempo-dev-identity-mapping-v1'),
  exportedAt: z.string().datetime(),
  organizationId: opaque,
  organizationSlug: z.string().min(1).max(200),
  users: z.array(z.object({
    userId: opaque,
    userCreatedAt: z.string().datetime(),
    subjectId: opaque,
    subjectVersion: z.number().int().min(1).max(2_147_483_647),
  }).strict()).min(1).max(1000),
}).strict().superRefine((value, ctx) => {
  for (const field of ['userId', 'subjectId'] as const) {
    if (new Set(value.users.map((row) => row[field])).size !== value.users.length) {
      ctx.addIssue({ code: 'custom', path: ['users'], message: 'Correspondance dupliquée.' });
    }
  }
});
export type DevIdentityMapping = z.infer<typeof devIdentityMappingSchema>;
