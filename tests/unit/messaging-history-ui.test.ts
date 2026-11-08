import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { ConversationView } from '@/app/(app)/messagerie/[id]/conversation-view';

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock('@/app/(app)/messagerie/actions', () => ({ deleteMessageAction: vi.fn(), markConversationReadAction: vi.fn(), sendMessageAction: vi.fn() }));

describe('conversation conservée après arrêt de la messagerie', () => {
  it('laisse lire les messages existants sans proposer une nouvelle réponse', () => {
    const html = renderToStaticMarkup(createElement(ConversationView, {
      canSend: false, otherUserId: 'peer', userId: 'self', otherName: 'Collègue synthétique', otherEmoji: null, otherColor: undefined,
      otherImageUrl: null, otherZoom: 1, otherOffsetX: 0, otherOffsetY: 0, timeZone: 'Europe/Paris',
      messages: [{ id: 'message', subject: 'Passation', body: 'Message conservé synthétique', sentAt: new Date('2030-01-02T10:00:00Z'),
        senderId: 'peer', recipientId: 'self', readAt: new Date('2030-01-02T10:05:00Z'),
        sender: { id: 'peer', firstName: 'Collègue', lastName: 'Synthétique', displayName: null, avatarEmoji: null, avatarColor: null } }],
    }));
    expect(html).toContain('Message conservé synthétique');
    // Constat U5 : heure dans le fuseau de la personne, quel que soit celui du serveur.
    expect(html).toContain('2 janv. 2030, 11:00');
    expect(html).toContain('Cette conversation reste consultable');
    expect(html).not.toContain('conversation-body');
    expect(html).not.toContain('Envoyer le message');
  });
});
