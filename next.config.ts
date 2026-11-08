import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Déploiement VPS : serveur autonome (node .next/standalone/server.js)
  output: "standalone",
  poweredByHeader: false,
  devIndicators: false,
  // Défensif (constat X8, rapport A §8) : l'optimiseur d'images ne traite que
  // les images importées statiquement par l'application, sans paramètre.
  images: { localPatterns: [{ pathname: '/_next/static/media/**', search: '' }] },
  experimental: {
    // Les avatars sont bornés à 5 Mo par les actions applicatives. La limite
    // Next par défaut (1 Mo) les rejetait avant notre validation et son message
    // utilisateur ; 6 Mo laisse uniquement la marge multipart nécessaire.
    serverActions: { bodySizeLimit: '6mb' },
  },
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'Referrer-Policy', value: 'same-origin' },
          {
            key: 'Permissions-Policy',
            value: 'camera=(), microphone=(), geolocation=(), browsing-topics=()',
          },
        ],
      },
    ];
  },
};

export default nextConfig;
