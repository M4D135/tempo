import { Alert } from '@/components/ui';
import type { JobHealthBanner as JobHealthBannerData } from '@/server/services/job-health';

// Bandeau de supervision des tâches planifiées (lot 17, suite du constat X4).
// Rien quand tout va bien, quand la table est vide ou pour une personne qui
// n'administre pas la plateforme (banner === null).
export function JobHealthBanner({ banner }: { banner: JobHealthBannerData | null }) {
  if (!banner) return null;
  if (banner.unavailable) {
    return (
      <Alert level="warning" title="État des tâches planifiées indisponible">
        Tempo n’a pas pu lire le suivi des tâches planifiées. Rechargez la page ; si le message revient, consultez le journal de l’application sur le serveur.
      </Alert>
    );
  }
  if (banner.alerts.length === 0) return null;
  const count = banner.alerts.length;
  return (
    <Alert
      level={banner.alerts.some((alert) => alert.severity === 'danger') ? 'danger' : 'warning'}
      title={count === 1 ? 'Une tâche planifiée demande votre attention' : `${count} tâches planifiées demandent votre attention`}
    >
      <ul className="space-y-2">
        {banner.alerts.map((alert) => (
          <li key={alert.job}>
            <span className="font-medium">{alert.title}.</span> {alert.detail}
            <span className="block text-muted">{alert.action}</span>
          </li>
        ))}
      </ul>
    </Alert>
  );
}
