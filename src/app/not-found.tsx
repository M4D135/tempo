import Link from 'next/link';
import { House } from 'lucide-react';
import { TempoLogo } from '@/components/logo';
import { ThemeRestore } from '@/components/theme-restore';

export default function NotFound() {
  return (
    <main className="min-h-screen bg-bg flex items-center justify-center px-4">
      {/* Document de secours de notFound() : le thème est réappliqué ici. */}
      <ThemeRestore />
      <div className="max-w-md text-center space-y-5 fade-up">
        <TempoLogo className="h-14 w-14 mx-auto" />
        <h1 className="text-2xl font-semibold tracking-tight">Page introuvable</h1>
        <p className="text-muted">
          Cette page n’existe pas ou ne vous est pas accessible. Si vous avez suivi
          un lien interne, il est peut-être périmé.
        </p>
        <Link
          href="/accueil"
          className="press inline-flex h-11 px-5 rounded-control bg-primary text-primary-fg text-sm font-medium items-center gap-2"
        >
          <House className="h-4 w-4" aria-hidden />
          Retour à l’accueil
        </Link>
      </div>
    </main>
  );
}
