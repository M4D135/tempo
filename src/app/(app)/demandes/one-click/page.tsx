// Page de retour des décisions en un clic : un résultat, une phrase, un
// bouton vers la demande. Aucune donnée sensible n'y figure.

import type { Metadata } from 'next';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { requirePageUser } from '@/server/auth';
import { Card, PageHeader } from '@/components/ui';
import { CheckCircle2, CircleAlert, Clock } from 'lucide-react';

export const metadata: Metadata = { title: 'Décision en un clic' };

const MESSAGES: Record<string, { icon: typeof CheckCircle2; tone: string; title: string; body: string }> = {
  approuvee: {
    icon: CheckCircle2,
    tone: 'text-success',
    title: 'Demande pré-validée',
    body: 'La demande a été pré-validée. Le demandeur est prévenu et le planning est à jour.',
  },
  'lien-expire': {
    icon: Clock,
    tone: 'text-warning',
    title: 'Ce lien a fait son temps',
    body: 'La demande a changé depuis l’envoi de l’email ou a déjà été décidée. Ouvrez-la pour voir son état actuel.',
  },
  'lien-invalide': {
    icon: CircleAlert,
    tone: 'text-danger',
    title: 'Lien invalide',
    body: 'Ce lien de décision n’est pas ou plus valide. Ouvrez vos pré-validations pour agir.',
  },
};

export default async function OneClickResultPage({
  searchParams,
}: {
  searchParams: Promise<{ result?: string; request?: string }>;
}) {
  await requirePageUser();
  const params = await searchParams;
  const outcome = MESSAGES[params.result ?? ''] ? (params.result as string) : 'lien-invalide';
  const message = MESSAGES[outcome]!;
  const Icon = message.icon;
  if (!params.result) redirect('/accueil');

  return (
    <div className="mx-auto max-w-2xl space-y-6 fade-up">
      <PageHeader
        backHref={params.request ? `/demandes/${params.request}` : '/accueil'}
        backLabel={params.request ? 'La demande' : 'Accueil'}
        title="Décision en un clic"
      />
      <Card className="flex items-start gap-4 p-6">
        <Icon className={`mt-0.5 h-8 w-8 shrink-0 ${message.tone}`} aria-hidden />
        <div>
          <h2 className="font-semibold">{message.title}</h2>
          <p className="mt-1 text-sm leading-relaxed text-muted">{message.body}</p>
          {params.request && (
            <Link
              href={`/demandes/${params.request}`}
              className="press tempo-primary mt-4 inline-flex h-10 items-center rounded-control bg-primary px-4 text-sm font-medium text-primary-fg"
            >
              Voir la demande
            </Link>
          )}
        </div>
      </Card>
    </div>
  );
}
