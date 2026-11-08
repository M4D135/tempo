import type { MetadataRoute } from 'next';
import { APP_CANVAS, APP_DESCRIPTION, APP_ICONS, APP_NAME } from '@/lib/app-identity';

// Lot 18 : Tempo s'installe sur l'écran d'accueil d'un téléphone. Pas de
// service worker, de notification push ni de mode hors ligne : ce manifeste
// ne fait que décrire l'application. Servi sans session (les navigateurs le
// demandent sans cookie) ; il ne contient aucune donnée d'organisation.
export default function manifest(): MetadataRoute.Manifest {
  return {
    id: '/',
    name: APP_NAME,
    short_name: APP_NAME,
    description: APP_DESCRIPTION,
    lang: 'fr',
    dir: 'ltr',
    start_url: '/accueil',
    scope: '/',
    display: 'standalone',
    // Le thème sombre est celui que Tempo affiche par défaut.
    background_color: APP_CANVAS.dark,
    theme_color: APP_CANVAS.dark,
    icons: APP_ICONS.map((icon) => ({
      src: `/icon/${icon.id}`,
      sizes: `${icon.size}x${icon.size}`,
      type: 'image/png',
      purpose: icon.purpose,
    })),
  };
}
