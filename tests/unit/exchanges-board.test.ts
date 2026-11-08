import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock('@/app/(app)/planning-equipe/echanges/actions', () => ({
  applyReplacementAction: vi.fn(), previewReplacementAction: vi.fn(), proposeSwapAction: vi.fn(), respondSwapAction: vi.fn(),
}));
import { ExchangesBoard } from '@/app/(app)/planning-equipe/echanges/exchanges-board';

type Data = Parameters<typeof ExchangesBoard>[0]['data'];
const offered = { id: 'one', version: 1, userId: 'a', userName: 'Alice', date: '2030-01-07', startMinute: 480, endMinute: 960, endDayOffset: 0, slotCode: 'DAY', positionCode: 'POSTE' };
const requested = { ...offered, id: 'two', userId: 'b', userName: 'Bob', date: '2030-01-09' };
function data(status: Data['swaps'][number]['status'] = 'PEER_PENDING'): Data {
  return { canCreate: true, canManage: false, shifts: [offered, requested], members: [], swaps: [{ id: 'swap', version: 1,
    requesterId: 'a', recipientId: 'b', requesterName: 'Alice', recipientName: 'Bob', message: 'Message partagé', status, invalidationReason: null, offered, requested }] };
}
function render(value: Data, actorId: string) {
  return renderToStaticMarkup(createElement(ExchangesBoard, { data: value, actorId }));
}

describe('parcours affichés des échanges et remplacements', () => {
  it('garde les réponses historiques quand les nouvelles propositions sont désactivées', () => {
    const html = render({ ...data(), canCreate: false, canManage: true }, 'b');
    expect(html).not.toContain('Préparer un remplacement');
    expect(html).not.toContain('Proposer un échange');
    expect(html).toContain('Échanges à suivre');
    expect(html).toContain('Les propositions déjà reçues restent à traiter');
  });

  it('propose les deux choix de créneau au salarié et réserve la réponse à son destinataire', () => {
    const owner = render(data(), 'a');
    expect(owner).toContain('Mon créneau');
    expect(owner).toContain('Créneau du collègue');
    expect(owner).toContain('Annuler ma proposition');
    expect(owner).not.toContain('J’accepte cet échange');
    expect(owner).not.toContain('Prévisualiser le remplacement');
    const recipient = render(data(), 'b');
    expect(recipient).toContain('J’accepte cet échange');
    expect(recipient).toContain('Je refuse cet échange');
    expect(recipient).not.toContain('Valider et appliquer l’échange');
  });
  it('présente la prévisualisation au manager sans permettre une application avant son résultat', () => {
    const html = render({ ...data('MANAGER_PENDING'), canManage: true, members: [{ id: 'c', name: 'Camille' }] }, 'manager');
    expect(html).toContain('Prévisualiser le remplacement');
    expect(html).not.toContain('Appliquer ce remplacement');
    expect(html).toContain('Valider et appliquer l’échange');
  });
  it('demande un autre responsable quand le manager participe lui-même à l’échange', () => {
    const html = render({ ...data('MANAGER_PENDING'), canManage: true }, 'a');
    expect(html).toContain('Un autre responsable doit valider cet échange');
    expect(html).not.toContain('Valider et appliquer l’échange');
  });
  it('conserve l’historique périmé sans action de réponse et échappe les messages partagés', () => {
    const value = data('STALE');
    value.swaps[0].message = '<script>synthetic</script>';
    const html = render(value, 'b');
    expect(html).toContain('Planning modifié — nouvelle proposition nécessaire');
    expect(html).not.toContain('J’accepte cet échange');
    expect(html).toContain('&lt;script&gt;synthetic&lt;/script&gt;');
  });
});
