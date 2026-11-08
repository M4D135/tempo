import { Skeleton } from '@/components/ui';
import { NavigationSignal } from '@/components/navigation-signal';

// État de chargement générique des pages authentifiées : squelette calme,
// même gabarit que les vraies pages pour éviter les sauts de mise en page.
export default function AppLoading() {
  return (
    <div className="space-y-6" aria-busy="true" aria-label="Chargement">
      <NavigationSignal />
      <div className="space-y-2">
        <Skeleton className="h-8 w-64" />
        <Skeleton className="h-4 w-40" />
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
        <Skeleton className="h-32 rounded-card" />
        <Skeleton className="h-32 rounded-card" />
        <Skeleton className="h-32 rounded-card hidden lg:block" />
      </div>
      <Skeleton className="h-64 rounded-card" />
    </div>
  );
}
