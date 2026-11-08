import type { Metadata } from 'next';
import Link from 'next/link';
import { CircleCheck, ShieldCheck, TriangleAlert } from 'lucide-react';
import { TempoWordmark } from '@/components/logo';
import { Button, Card } from '@/components/ui';
import { readOneClickToken } from '@/server/services/notify-emails';

export const metadata: Metadata = {
  title: 'Décision sécurisée',
  robots: { index: false, follow: false },
};

const RESULTS: Record<string, { title: string; description: string; success: boolean }> = {
  approuvee: {
    title: 'Demande pré-validée',
    description: 'Votre décision a bien été enregistrée.',
    success: true,
  },
  'lien-expire': {
    title: 'Lien arrivé à expiration',
    description: 'La demande a changé, a déjà été traitée ou vos droits ont évolué. Ouvrez Tempo pour consulter son état actuel.',
    success: false,
  },
  'trop-de-tentatives': {
    title: 'Trop de tentatives',
    description: 'Trop de décisions ont été tentées depuis cette adresse. Patientez une minute avant de rouvrir le lien. Aucune décision n’a été enregistrée.',
    success: false,
  },
  'lien-invalide': {
    title: 'Lien invalide',
    description: 'Ce lien est incomplet, altéré ou expiré. Aucune décision n’a été enregistrée.',
    success: false,
  },
};

export default async function EmailDecisionPage({
  searchParams,
}: {
  searchParams: Promise<{ token?: string | string[]; result?: string | string[] }>;
}) {
  const params = await searchParams;
  const resultCode = typeof params.result === 'string' ? params.result : null;
  const result = resultCode ? RESULTS[resultCode] ?? RESULTS['lien-invalide'] : null;
  const token = typeof params.token === 'string' ? params.token : '';
  const payload = result ? null : readOneClickToken(token);
  const canApprove = payload?.action === 'approve';

  return (
    <main className="flex min-h-screen items-center justify-center bg-bg px-4 py-12">
      <div className="w-full max-w-md space-y-6 fade-up">
        <div className="flex justify-center">
          <Link href="/" aria-label="Accueil Tempo"><TempoWordmark className="h-11" /></Link>
        </div>
        <Card className="space-y-5 p-7 text-center">
          {result ? (
            <>
              <span className={result.success
                ? 'mx-auto inline-flex rounded-full bg-success-soft p-3 text-success'
                : 'mx-auto inline-flex rounded-full bg-warning-soft p-3 text-warning'}
              >
                {result.success
                  ? <CircleCheck className="h-7 w-7" aria-hidden />
                  : <TriangleAlert className="h-7 w-7" aria-hidden />}
              </span>
              <div>
                <h1 className="text-xl font-semibold">{result.title}</h1>
                <p className="mt-2 text-sm leading-relaxed text-muted">{result.description}</p>
              </div>
              <Link
                href="/login"
                className="press inline-flex h-10 items-center justify-center rounded-control bg-primary px-4 text-sm font-medium text-primary-fg"
              >
                Ouvrir Tempo
              </Link>
            </>
          ) : canApprove ? (
            <>
              <span className="mx-auto inline-flex rounded-full bg-primary-soft p-3 text-primary-ink">
                <ShieldCheck className="h-7 w-7" aria-hidden />
              </span>
              <div>
                <h1 className="text-xl font-semibold">Confirmer la pré-validation</h1>
                <p className="mt-2 text-sm leading-relaxed text-muted">
                  Le simple fait d’ouvrir l’email n’a rien modifié. Confirmez explicitement votre décision ci-dessous.
                </p>
              </div>
              <form action="/api/v1/decisions/one-click" method="post">
                <input type="hidden" name="token" value={token} />
                <Button type="submit" size="lg" className="w-full">Confirmer la pré-validation</Button>
              </form>
              <p className="text-xs text-faint">Lien personnel valable trois jours et une seule fois.</p>
            </>
          ) : (
            <>
              <span className="mx-auto inline-flex rounded-full bg-warning-soft p-3 text-warning">
                <TriangleAlert className="h-7 w-7" aria-hidden />
              </span>
              <div>
                <h1 className="text-xl font-semibold">Lien invalide ou expiré</h1>
                <p className="mt-2 text-sm text-muted">Aucune décision n’a été enregistrée.</p>
              </div>
              <Link href="/login" className="text-sm font-medium text-primary-ink hover:underline">Ouvrir Tempo</Link>
            </>
          )}
        </Card>
      </div>
    </main>
  );
}
