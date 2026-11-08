// Laboratoire d’ambiances : prévisualiser les célébrations d’anniversaire et
// régler les moments d’ambiance (activation, couleur) — sans attendre
// la bonne date. L’apparence du bandeau LED, elle, se règle et se
// prévisualise par équipe dans « Messages du jour » — rien ici.

import { Card } from '@/components/ui';
import type { AmbienceMoment, AmbienceOverrides } from '@/lib/ambience';
import { SelfBirthdayCard, TeamBirthdaysAlert } from '@/app/(app)/accueil/birthday-celebration';
import type { CelebrationSettings } from '@/server/services/celebrations';
import { AmbienceEditor } from './ambience-editor';

export function AmbiancesLab({
  moments,
  celebrations,
}: {
  moments: readonly AmbienceMoment[];
  celebrations: CelebrationSettings;
}) {
  const ambience = celebrations.ambience as AmbienceOverrides | undefined;
  return (
    <div className="space-y-6">
      <Card className="space-y-4 p-5">
        <h2 className="text-sm font-semibold">Anniversaires</h2>
        <p className="text-xs text-muted">
          Aperçu avec des substituts &lt;prénom&gt; — en production, les vrais
          prénoms des personnes concernées prennent la place. La carte
          n’apparaît que le jour J pour la personne ; l’alerte collègues ne
          montre que les prénoms rendus visibles (jamais l’âge ni la date).
          Réglages dans la section Célébrations ci-dessus.
        </p>
        <SelfBirthdayCard firstName="<prénom>" settings={celebrations} />
        <TeamBirthdaysAlert names={['<prénom 1>', '<prénom 2>']} settings={celebrations} />
      </Card>

      <AmbienceEditor
        moments={moments}
        initial={ambience ?? {}}
        density={celebrations.seasonDensity}
      />
    </div>
  );
}
