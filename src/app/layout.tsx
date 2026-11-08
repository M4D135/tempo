import type { Metadata, Viewport } from "next";
import {
  Doto,
  Geist,
  Geist_Mono,
  JetBrains_Mono,
  Lora,
  Nunito,
  Sora,
  Space_Grotesk,
  Source_Serif_4,
} from "next/font/google";
import "./globals.css";
import { cookies, headers } from "next/headers";
import { APP_CANVAS, APP_DESCRIPTION, APPLE_ICON_SIZE } from "@/lib/app-identity";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
  preload: false,
});

const nunito = Nunito({
  variable: "--font-nunito",
  subsets: ["latin"],
  preload: false,
});

const sourceSerif = Source_Serif_4({
  variable: "--font-serif-ui",
  subsets: ["latin"],
  preload: false,
});

const sora = Sora({
  variable: "--font-sora",
  subsets: ["latin"],
  preload: false,
});

const spaceGrotesk = Space_Grotesk({
  variable: "--font-space-grotesk",
  subsets: ["latin"],
  preload: false,
});

const lora = Lora({
  variable: "--font-lora",
  subsets: ["latin"],
  preload: false,
});

const jetbrainsMono = JetBrains_Mono({
  variable: "--font-jetbrains-mono",
  subsets: ["latin"],
  preload: false,
});

const doto = Doto({
  variable: "--font-led",
  subsets: ["latin", "latin-ext"],
  weight: "variable",
  axes: ["ROND"],
  preload: false,
});


export const metadata: Metadata = {
  metadataBase: new URL(process.env.APP_BASE_URL ?? "http://localhost:3000"),
  title: {
    default: "Tempo — Planning, pointage et gestion d’équipe",
    template: "%s · Tempo",
  },
  description: APP_DESCRIPTION,
  // Lot 18 : `metadata.icons` étant fixé ici, Next n'ajoute pas lui-même les
  // icônes générées (src/app/icon.tsx, apple-icon.tsx) : l'icône iOS est donc
  // déclarée explicitement ; celles du manifeste ne servent qu'à l'installation.
  icons: {
    icon: "/icon.svg",
    apple: [{ url: "/apple-icon", sizes: `${APPLE_ICON_SIZE}x${APPLE_ICON_SIZE}`, type: "image/png" }],
  },
};

export const viewport: Viewport = {
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: APP_CANVAS.light },
    { media: "(prefers-color-scheme: dark)", color: APP_CANVAS.dark },
  ],
};

// Applique le thème avant le premier rendu pour éviter tout flash.
// Le sombre est la valeur par défaut de la plateforme ; le bouton lune/soleil
// (ou la palette de commandes) permet de revenir au clair, et le choix est
// mémorisé pour la session.
const themeInit = `
try {
  const stored = localStorage.getItem('tempo-theme');
  const dark = stored ? stored === 'dark' : true;
  if (dark) document.documentElement.classList.add('dark');
} catch {}
`;

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  // Thème et police lus côté SERVEUR (cookie de préférence) : le premier
  // rendu est déjà habillé — aucun flash, aucun mismatch d'hydratation.
  const jar = await cookies();
  const nonce = (await headers()).get('x-nonce') ?? '';
  const theme = jar.get('tempo:pref:theme')?.value ?? 'tempo';
  const font = jar.get('tempo:pref:police')?.value ?? 'geiste';
  const safeTheme = /^[a-z]{1,20}$/.test(theme) ? theme : 'tempo';
  const safeFont = /^[a-z]{1,20}$/.test(font) ? font : 'geiste';
  return (
    <html
      lang="fr"
      data-theme={safeTheme}
      data-font={safeFont}
      className={`${geistSans.variable} ${geistMono.variable} ${doto.variable} ${nunito.variable} ${sourceSerif.variable} ${sora.variable} ${spaceGrotesk.variable} ${lora.variable} ${jetbrainsMono.variable} h-full antialiased`}
      suppressHydrationWarning
    >
      <head>
        <script nonce={nonce || undefined} dangerouslySetInnerHTML={{ __html: themeInit }} />
      </head>
      <body className="min-h-full flex flex-col">{children}</body>
    </html>
  );
}
