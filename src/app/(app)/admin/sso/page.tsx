import type { Metadata } from 'next';
import { PageHeader } from '@/components/ui';
import { getSsoSettingsView } from '@/server/services/sso-settings';
import { SsoEditor } from './sso-editor';
import { requirePagePermission } from '@/server/page-guards';

export const metadata: Metadata = { title: 'Connexion SSO' };

// Réglage SSO administrable : la base prime, l'environnement (OIDC_*) reste
// le repli du déploiement. Le bouton SSO n'apparaît à la connexion que si
// une configuration complète et activée existe.
export default async function AdminSsoPage() {
  const admin = await requirePagePermission('user.manage');
  const settings = await getSsoSettingsView(admin.organizationId);

  return (
    <div className="space-y-5">
      <PageHeader
        backHref="/admin"
        backLabel="Administration"
        title="Connexion SSO"
        subtitle="Fédération OIDC générique (Entra ID, Google, Keycloak…) — activable ici, sans redéploiement."
      />
      <SsoEditor settings={settings} />
    </div>
  );
}
