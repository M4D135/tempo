import { describe, expect, it } from 'vitest';
import { devIdentityMappingSchema } from '@/server/domain/dev-identity-mapping';
const entry = { userId: 'opaque-user', userCreatedAt: '2026-01-01T00:00:00.000Z', subjectId: 'opaque-subject', subjectVersion: 1 };
const sample = { format: 'tempo-dev-identity-mapping-v1', exportedAt: '2026-10-23T00:00:00.000Z', organizationId: 'opaque-org', organizationSlug: 'organization', users: [entry] };
describe('format strict de correspondance DEV', () => {
  it('accepte uniquement les champs de provenance opaques', () => expect(devIdentityMappingSchema.safeParse(sample).success).toBe(true));
  it('refuse les données personnelles ajoutées', () => expect(devIdentityMappingSchema.safeParse({ ...sample, users: [{ ...entry, email: 'private@example.test' }] }).success).toBe(false));
  it('refuse les doublons d’utilisateurs ou de sujets', () => {
    expect(devIdentityMappingSchema.safeParse({ ...sample, users: [entry, { ...entry, subjectId: 'second' }] }).success).toBe(false);
    expect(devIdentityMappingSchema.safeParse({ ...sample, users: [entry, { ...entry, userId: 'second' }] }).success).toBe(false);
  });
  it('refuse versions nulles et identifiants non opaques', () => {
    expect(devIdentityMappingSchema.safeParse({ ...sample, users: [{ ...entry, subjectVersion: 0 }] }).success).toBe(false);
    expect(devIdentityMappingSchema.safeParse({ ...sample, users: [{ ...entry, userId: 'user@example.test' }] }).success).toBe(false);
  });
  it('borne les lots à 1 000 comptes explicites', () => {
    expect(devIdentityMappingSchema.safeParse({ ...sample, users: [] }).success).toBe(false);
    expect(devIdentityMappingSchema.safeParse({ ...sample, users: Array.from({ length: 1001 }, (_, i) => ({ ...entry, userId: `u${i}`, subjectId: `s${i}` })) }).success).toBe(false);
  });
});
