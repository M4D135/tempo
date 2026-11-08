import { describe, expect, it } from 'vitest';
import { buildCalendarHolidayIndex } from '@/server/domain/calendar-holidays';

describe('index des jours fériés du calendrier', () => {
  it('n’applique un jour local qu’aux membres du calendrier concerné', () => {
    const index = buildCalendarHolidayIndex({
      members: [
        { id: 'alice', site: { holidayCalendarId: 'metropole' } },
        { id: 'bruno', site: { holidayCalendarId: 'alsace' } },
      ],
      calendars: [
        { id: 'metropole', name: 'Métropole', holidays: [] },
        {
          id: 'alsace',
          name: 'Alsace-Moselle',
          holidays: [{ date: '2026-12-26', name: '2ème jour de Noël' }],
        },
      ],
    });

    expect(index.byDate.get('2026-12-26')).toMatchObject({
      label: '2ème jour de Noël',
      userIds: ['bruno'],
      totalMembers: 2,
      appliesToAll: false,
    });
    expect(index.byUserId.get('alice')?.has('2026-12-26')).toBe(false);
    expect(index.byUserId.get('bruno')?.get('2026-12-26')).toBe('2ème jour de Noël');
  });

  it('fusionne les calendriers qui portent le même férié sans perdre sa portée', () => {
    const index = buildCalendarHolidayIndex({
      members: [
        { id: 'alice', site: { holidayCalendarId: 'a' } },
        { id: 'bruno', site: { holidayCalendarId: 'b' } },
      ],
      calendars: [
        { id: 'a', name: 'A', holidays: [{ date: '2026-08-15', name: 'Assomption' }] },
        { id: 'b', name: 'B', holidays: [{ date: '2026-08-15', name: 'Assomption' }] },
      ],
    });

    expect(index.markers).toHaveLength(1);
    expect(index.markers[0]).toMatchObject({
      names: ['Assomption'],
      userIds: ['alice', 'bruno'],
      appliesToAll: true,
    });
  });

  it('ne choisit pas arbitrairement un calendrier pour un membre sans site', () => {
    const index = buildCalendarHolidayIndex({
      members: [{ id: 'alice', site: null }],
      calendars: [
        { id: 'a', name: 'A', holidays: [{ date: '2026-01-01', name: 'Jour de l’an' }] },
        { id: 'b', name: 'B', holidays: [{ date: '2026-01-02', name: 'Férié local' }] },
      ],
    });

    expect(index.markers).toEqual([]);
    expect(index.byUserId.get('alice')?.size).toBe(0);
  });

  it('utilise le calendrier unique pour un membre sans site', () => {
    const index = buildCalendarHolidayIndex({
      members: [{ id: 'alice', site: null }],
      calendars: [{
        id: 'fr',
        name: 'France',
        holidays: [{ date: '2026-01-01', name: 'Jour de l’an' }],
      }],
    });

    expect(index.byUserId.get('alice')?.get('2026-01-01')).toBe('Jour de l’an');
    expect(index.byDate.get('2026-01-01')?.appliesToAll).toBe(true);
  });

  it('borne la portée aux rattachements actifs le jour du férié', () => {
    const index = buildCalendarHolidayIndex({
      members: [
        {
          id: 'alice',
          site: { holidayCalendarId: 'fr' },
          activeStart: '2026-01-01',
          activeEnd: '2026-12-31',
        },
        {
          id: 'bruno',
          site: { holidayCalendarId: 'fr' },
          activeStart: '2026-09-01',
          activeEnd: '2026-12-31',
        },
      ],
      calendars: [{
        id: 'fr',
        name: 'France',
        holidays: [{ date: '2026-08-15', name: 'Assomption' }],
      }],
    });

    expect(index.byUserId.get('bruno')?.has('2026-08-15')).toBe(false);
    expect(index.byDate.get('2026-08-15')).toMatchObject({
      userIds: ['alice'],
      totalMembers: 1,
      appliesToAll: true,
    });
  });
});
