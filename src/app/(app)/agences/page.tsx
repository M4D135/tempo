import type { Metadata } from 'next';
import { Building2, MapPin, Users } from 'lucide-react';
import { requirePageUser } from '@/server/auth';
import { Card, EmptyState, PageHeader, Pill } from '@/components/ui';
import { listSites } from '@/server/services/sites';
import { AgenciesMap } from './agencies-map';

export const metadata: Metadata = { title: 'Sites & agences' };

// Annuaire des agences de l'organisation, ouvert à tous les comptes actifs :
// adresses complètes et carte quand les coordonnées sont renseignées.
export default async function AgenciesPage() {
  const user = await requirePageUser();
  const sites = await listSites(user.organizationId);
  const active = sites.filter((site) => site.active);
  const mapped = active.filter((site) => site.latitude != null && site.longitude != null);
  const unmapped = active.filter((site) => site.latitude == null || site.longitude == null);

  return (
    <div className="mx-auto max-w-5xl space-y-5 fade-up">
      <PageHeader
        title="Sites & agences"
        subtitle="Où travaille chacun, adresses complètes et carte de l’entreprise."
      />

      {active.length === 0 ? (
        <Card>
          <EmptyState
            icon={<Building2 className="h-8 w-8 text-faint" aria-hidden />}
            title="Aucun site renseigné"
            description="L’administration définit les sites et agences : leurs adresses apparaîtront ici, avec la carte."
          />
        </Card>
      ) : (
        <>
          {mapped.length > 0 && (
            <Card className="p-3 sm:p-4">
              <AgenciesMap
                sites={mapped.map((site) => ({
                  id: site.id,
                  name: site.name,
                  address: site.address,
                  postalCode: site.postalCode,
                  city: site.city,
                  latitude: site.latitude!,
                  longitude: site.longitude!,
                  userCount: site.userCount,
                }))}
              />
              {unmapped.length > 0 && (
                <p className="mt-2 px-1 text-xs text-muted">
                  {unmapped.length} site{unmapped.length > 1 ? 's' : ''} sans coordonnées
                  ({unmapped.map((site) => site.name).join(', ')}) : visible
                  {unmapped.length > 1 ? 's' : ''} dans la liste uniquement.
                </p>
              )}
            </Card>
          )}

          <div className="grid gap-3 md:grid-cols-2">
            {active.map((site) => (
              <Card key={site.id} className="p-4">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <h2 className="text-sm font-semibold leading-snug">{site.name}</h2>
                    <p className="mt-1 flex items-start gap-1.5 text-sm text-muted">
                      <MapPin className="mt-0.5 h-4 w-4 shrink-0 text-primary-ink" aria-hidden />
                      <span>
                        {site.address
                          ? `${site.address}${site.postalCode ? `, ${site.postalCode}` : ''}`
                          : 'Adresse non renseignée'}
                        {site.city ? ` — ${site.city}` : ''}
                      </span>
                    </p>
                  </div>
                  <Pill tone="neutral">
                    <Users className="mr-1 inline h-3 w-3" aria-hidden />
                    {site.userCount}
                  </Pill>
                </div>
                {site.latitude != null && site.longitude != null && (
                  <a
                    href={`https://www.openstreetmap.org/?mlat=${site.latitude}&mlon=${site.longitude}#map=15/${site.latitude}/${site.longitude}`}
                    target="_blank"
                    rel="noreferrer noopener"
                    className="mt-3 inline-flex text-xs font-medium text-primary-ink hover:underline"
                  >
                    Ouvrir dans OpenStreetMap
                  </a>
                )}
              </Card>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
