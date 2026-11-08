import { describe, expect, it } from 'vitest';
import { permissionArrayContains } from '@/server/acl/json-filter';

describe('filtre JSON PostgreSQL des permissions', () => {
  it('produit un fragment tableau pour array_contains', () => {
    const fragment = permissionArrayContains('request.approve.any');

    expect(fragment).toEqual(['request.approve.any']);
    expect(Array.isArray(fragment)).toBe(true);
  });
});
