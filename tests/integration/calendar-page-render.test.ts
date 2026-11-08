import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { User } from '@/generated/prisma/client';
import { db } from '@/server/db';

const mocks = vi.hoisted(() => ({ user: null as unknown, cookies: new Map<string, string>() }));
vi.mock('@/server/auth', () => ({ requirePageUser: async () => mocks.user, requireUser: async () => mocks.user }));
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: (name: string) => (mocks.cookies.has(name) ? { value: mocks.cookies.get(name) } : undefined), set: () => {}, delete: () => {} }),
  headers: async () => new Headers(),
}));
vi.mock('next/navigation', () => ({
  redirect: (url: string) => { throw new Error(`REDIRECT:${url}`); },
  useRouter: () => ({ push: () => {}, replace: () => {}, refresh: () => {} }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => '/calendrier',
}));

import CalendarPage from '@/app/(app)/calendrier/page';

const run = `calrender-${Date.now()}`;

async function render(params: Record<string, string>) {
  const element = await CalendarPage({ searchParams: Promise.resolve(params) });
  return renderToStaticMarkup(element);
}

describe.skipIf(!process.env.DATABASE_URL)('Rendu du calendrier', () => {
  let org = '';
  let admin: User;

  beforeAll(async () => {
    org = (await db.organization.create({ data: { name: run, slug: run } })).id;
    const teamA = (await db.team.create({ data: { organizationId: org, name: 'Accueil' } })).id;
    const teamB = (await db.team.create({ data: { organizationId: org, name: 'Support' } })).id;
    admin = await db.user.create({ data: { organizationId: org, email: `${run}-admin@test.local`, firstName: 'Admin', lastName: 'Calendrier', isSuperAdmin: true, primaryTeamId: teamA } });
    const type = await db.leaveType.create({ data: { organizationId: org, code: 'CP', label: 'Congés payés', privacyLevel: 'PUBLIC', requiresBalance: false } });
    const people: User[] = [];
    for (let index = 0; index < 40; index += 1) {
      people.push(await db.user.create({ data: { organizationId: org, email: `${run}-p${index}@test.local`, firstName: `Personne${String(index).padStart(2, '0')}`, lastName: 'Test', primaryTeamId: index < 24 ? teamA : teamB } }));
    }
    await db.leaveRequest.createMany({ data: people.map((person, index) => {
      const start = `2026-${String(7 + (index % 6)).padStart(2, '0')}-${String(3 + (index % 20)).padStart(2, '0')}`;
      return { organizationId: org, userId: person.id, leaveTypeId: type.id, startDate: start, endDate: start, chargedQuantity: 1, status: index % 4 === 0 ? 'PENDING' : 'APPROVED' };
    }) });
    const { passwordHash: _ignored, ...safe } = await db.user.findUniqueOrThrow({ where: { id: admin.id } });
    void _ignored;
    mocks.user = safe;
  });

  afterAll(async () => {
    if (!org) return;
    await db.auditEvent.deleteMany({ where: { organizationId: org } });
    await db.leaveRequest.deleteMany({ where: { organizationId: org } });
    await db.user.updateMany({ where: { organizationId: org }, data: { primaryTeamId: null } });
    await db.team.deleteMany({ where: { organizationId: org } });
    await db.user.deleteMany({ where: { organizationId: org } });
    await db.leaveType.deleteMany({ where: { organizationId: org } });
    await db.organization.deleteMany({ where: { id: org } });
  });
  it('mesure le poids du semestre', async () => {

    const sizes: Record<string, number> = {};
    const cases = [
      ['semaine', { affichage: 'planning', periode: 'semaine' }],
      ['mois', { affichage: 'planning', periode: 'mois' }],
      ['trimestre', { affichage: 'planning', periode: 'trimestre' }],
      ['semestre', { affichage: 'planning', periode: 'semestre' }],
    ] as const;
    for (const [label, choice] of cases) {
      const html = await render({ mois: '2026-08', equipe: 'toutes', ...choice });
      sizes[label] = Math.round(html.length / 1024);
    }
    console.log('SIZES', sizes);
    expect(sizes.semestre).toBeLessThan(900);
  }, 60_000);
});
