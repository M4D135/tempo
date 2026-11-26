import type { Metadata } from 'next';
import type { StaticImageData } from 'next/image';
import { ThemedScreenshot } from '@/components/themed-screenshot';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import type { ReactNode } from 'react';
import {
  ArrowRight, BookOpenCheck, CalendarCheck, CalendarDays, Check, ChevronRight,
  ClipboardCheck, EyeOff, History, LayoutDashboard, LogIn, Palette, Repeat2,
  ShieldCheck, Users, type LucideIcon,
} from 'lucide-react';
import { TempoLogo } from '@/components/logo';
import { ThemeToggle } from '@/components/theme-toggle';
import { LegalTextLinks } from '@/components/legal-text';
import { getPublicLegalTextLinks } from '@/server/services/legal-texts';
import { isFirstRunPending } from '@/server/services/first-run-setup';
import { getSessionUser } from '@/server/auth';
import { homeDestination, isPublicLandingEnabled } from '@/lib/public-landing';
import planningLight from '../../../public/screenshots/team-planning-light.jpg';
import planningDark from '../../../public/screenshots/team-planning-dark.jpg';
import attendanceLight from '../../../public/screenshots/attendance-light.jpg';
import attendanceDark from '../../../public/screenshots/attendance-dark.jpg';
import setupLight from '../../../public/screenshots/team-setup-light.jpg';
import setupDark from '../../../public/screenshots/team-setup-dark.jpg';

const title = 'Tempo — Planning, pointage et gestion d’équipe';
const description = 'Horaires de bureau, rotations 2×8 ou 3×8, badgeuse, congés et relève : organisez le quotidien de vos équipes avec des fonctions configurables.';
export const metadata: Metadata = {
  title: { absolute: title }, description,
  alternates: { canonical: '/' },
  openGraph: {
    title, description, type: 'website', locale: 'fr_FR',
    images: [{ url: '/screenshots/team-planning-light.jpg', alt: 'Planning d’équipe Tempo avec des cycles et services publiés — données fictives' }],
  },
  twitter: { card: 'summary_large_image', title, description, images: ['/screenshots/team-planning-light.jpg'] },
};

const sectionClass = 'scroll-mt-20 px-4 py-16 sm:px-6 sm:py-24 lg:px-8';
const headingClass = 'text-balance text-3xl font-bold leading-tight tracking-[-0.035em] sm:text-5xl';
const primaryLink = 'tempo-primary press inline-flex bg-primary min-h-12 items-center justify-center gap-2 rounded-full px-6 font-semibold text-primary-fg';
const secondaryLink = 'press inline-flex min-h-12 items-center justify-center gap-2 rounded-full border border-line-strong bg-raised px-6 font-semibold text-fg';

function Eyebrow({ children }: { children: ReactNode }) {
  return <p className="mb-4 flex items-center gap-2 text-sm font-semibold text-primary-ink"><span className="h-px w-6 bg-primary" aria-hidden />{children}</p>;
}
function Feature({ icon: Icon, title: label, children, tone = 'primary' }: {
  icon: LucideIcon; title: string; children: ReactNode; tone?: 'primary' | 'success' | 'solar' | 'coral';
}) {
  const tones = { primary: 'bg-primary-soft text-primary-ink', success: 'bg-success-soft text-success', solar: 'bg-solar-soft text-solar', coral: 'bg-coral-soft text-coral' };
  return <article className="min-w-0 rounded-card border border-line bg-raised p-6 shadow-card">
    <span className={`inline-flex h-10 w-10 items-center justify-center rounded-control ${tones[tone]}`}><Icon className="h-5 w-5" aria-hidden /></span>
    <h3 className="mt-5 text-lg font-semibold tracking-tight">{label}</h3>
    <p className="mt-2 text-sm leading-relaxed text-muted">{children}</p>
  </article>;
}
function Detail({ title: label, children }: { title: string; children: ReactNode }) {
  return <li className="flex gap-3"><Check className="mt-1 h-4 w-4 shrink-0 text-success" aria-hidden /><div><h3 className="font-semibold">{label}</h3><p className="mt-1 text-sm leading-relaxed text-muted">{children}</p></div></li>;
}
function Capture({ light, dark, alt, label, hero = false }: {
  light: StaticImageData; dark: StaticImageData; alt: string; label: string; hero?: boolean;
}) {
  return <figure className="min-w-0">
    <div className="overflow-hidden rounded-panel border border-line bg-raised shadow-pop">
      <div className="flex min-h-11 items-center gap-3 border-b border-line bg-sunken px-4 py-2">
        <div className="flex shrink-0 gap-1.5" aria-hidden><span className="h-2 w-2 rounded-full bg-coral" /><span className="h-2 w-2 rounded-full bg-solar" /><span className="h-2 w-2 rounded-full bg-success" /></div>
        <span className="min-w-0 text-xs font-medium text-muted">{label}</span>
      </div>
      <div className="overflow-x-auto overscroll-x-contain" role="region" tabIndex={0} aria-label={`Capture : ${label}. Faites défiler horizontalement pour explorer l’écran.`}>
        <div className="w-full min-w-[760px] sm:min-w-0">
          <ThemedScreenshot light={light} dark={dark} alt={alt} hero={hero} />
        </div>
      </div>
    </div>
    <figcaption className="mt-3 flex flex-wrap justify-between gap-x-4 gap-y-1 text-xs leading-relaxed text-faint"><span>Écran de Tempo · données fictives</span><span className="sm:hidden">Faites glisser pour explorer.</span></figcaption>
  </figure>;
}

/** Constat R3 : liens vers les textes publiés par l'organisation de l'instance.
 * Instance à plusieurs organisations, rien de publié ou base injoignable : aucun lien. */
async function publishedLegalTextLinks() {
  try {
    return await getPublicLegalTextLinks(undefined);
  } catch {
    return [];
  }
}

export default async function LandingPage() {
  // La racine conduit droit à la connexion (ou à l'accueil d'une personne déjà
  // connectée) ; sur une instance vierge, à l'assistant de première
  // installation. La vitrine ci-dessous n'est servie que si l'exploitant la
  // demande (TEMPO_PUBLIC_LANDING=1) — la session n'est donc lue que sans elle.
  const firstRunPending = await isFirstRunPending();
  const landingEnabled = isPublicLandingEnabled();
  const destination = homeDestination({
    firstRunPending,
    landingEnabled,
    signedIn: !firstRunPending && !landingEnabled && (await getSessionUser()) !== null,
  });
  if (destination) redirect(destination);
  const legalLinks = await publishedLegalTextLinks();
  return <div className="min-h-screen bg-bg text-fg">
    <a href="#contenu" className="skip-link">Aller au contenu</a>
    <header className="fixed inset-x-0 top-0 z-50 border-b border-line bg-bg/95 backdrop-blur-xl">
      <nav className="mx-auto flex h-16 max-w-[88rem] items-center justify-between gap-3 px-4 sm:px-6 lg:px-8" aria-label="Navigation principale">
        <Link href="/" className="flex min-w-0 shrink-0 items-center gap-2.5" aria-label="Tempo — accueil"><TempoLogo className="h-8 w-8" /><span className="hidden leading-none min-[360px]:block"><span className="block font-bold tracking-tight">Tempo</span><span className="mt-1 hidden text-[0.6rem] font-semibold uppercase tracking-[0.15em] text-faint sm:block">Gestion d’équipe</span></span></Link>
        <div className="hidden items-center gap-6 xl:flex">{[['#planning', 'Planning'], ['#pointage', 'Pointage'], ['#continuite', 'Continuité'], ['#configuration', 'Configuration']].map(([href, label]) => <a key={href} href={href} className="text-sm text-muted hover:text-fg">{label}</a>)}</div>
        <div className="flex shrink-0 items-center gap-1 sm:gap-2">
          <ThemeToggle />
          <Link href="/login" className="press flex h-10 w-10 items-center justify-center gap-2 rounded-full text-muted hover:bg-sunken hover:text-fg sm:w-auto sm:px-3" aria-label="Se connecter"><LogIn className="h-4 w-4" aria-hidden /><span className="hidden text-sm font-medium sm:inline">Connexion</span></Link>
          <Link href="/demande-compte" className="tempo-primary press inline-flex bg-primary min-h-10 items-center justify-center rounded-full px-3 text-xs font-semibold text-primary-fg sm:px-5 sm:text-sm">Demander un accès</Link>
        </div>
      </nav>
    </header>
    <main id="contenu">
      <section id="produit" className="relative isolate overflow-hidden px-4 pb-12 pt-28 sm:px-6 sm:pb-16 sm:pt-36 lg:px-8">
        <div className="pointer-events-none absolute -right-48 -top-40 -z-10 h-[42rem] w-[42rem] rounded-full bg-primary-soft opacity-75 blur-3xl" aria-hidden />
        <div className="mx-auto max-w-[80rem]">
          <div className="grid items-end gap-8 lg:grid-cols-[1.2fr_1fr] lg:gap-16">
            <div><Eyebrow>Le quotidien de vos équipes</Eyebrow><h1 className="text-balance text-[clamp(3.25rem,6.5vw,5.5rem)] font-bold leading-[0.98] tracking-[-0.06em]">Vos équipes,<span className="block text-primary-ink">au bon rythme.</span></h1></div>
            <div className="max-w-xl lg:pb-1"><p className="text-lg leading-relaxed text-muted sm:text-xl">Planning, pointage et continuité d’équipe, au même endroit. Du bureau aux rotations de nuit, Tempo relie les horaires prévus, les heures réalisées et les décisions du responsable.</p><div className="mt-7 flex flex-col gap-3 sm:flex-row"><Link href="/login" className={primaryLink}>Accéder à Tempo<ArrowRight className="h-4 w-4" aria-hidden /></Link><a href="#ecrans" className={secondaryLink}>Voir les écrans<ChevronRight className="h-4 w-4" aria-hidden /></a></div></div>
          </div>
          <div className="mt-10 flex flex-wrap gap-2" aria-label="Organisations prises en charge">{['Horaires de bureau', 'Équipes en 2×8', 'Équipes en 3×8', 'Cycles sur mesure'].map((label) => <span key={label} className="rounded-full border border-line bg-raised px-4 py-2 text-xs font-medium text-muted sm:text-sm">{label}</span>)}</div>
          <div id="ecrans" className="mt-9 scroll-mt-24"><Capture light={planningLight} dark={planningDark} label="Planning d’équipe · cycles et services publiés" alt="Planning d’équipe Tempo avec plusieurs personnes affectées à des services de matin, d’après-midi et de nuit." hero /></div>
        </div>
      </section>
      <section id="planning" className={`${sectionClass} pt-8 sm:pt-12`} aria-labelledby="planning-title">
        <div className="mx-auto max-w-[80rem]">
          <div className="grid gap-6 lg:grid-cols-2 lg:gap-16"><div><Eyebrow>Préparer les horaires</Eyebrow><h2 id="planning-title" className={headingClass}>Un planning qui suit<br className="hidden sm:block" /> votre organisation.</h2></div><p className="max-w-xl self-end leading-relaxed text-muted sm:text-lg">Définissez vos cycles, affectez les personnes et préparez plusieurs scénarios. La simulation montre les besoins de couverture et les points à examiner avant de publier les horaires.</p></div>
          <div className="mt-10 grid gap-5 md:grid-cols-3">
            <Feature icon={Repeat2} title="Des rythmes propres à chaque équipe">Horaires de bureau, cycles nommés, groupes de rotation et affectations datées. Chaque groupe peut commencer à un jour différent du cycle.</Feature>
            <Feature icon={Users} title="La couverture, à l’heure près" tone="success">Besoins d’effectifs par date et plage horaire, pauses positionnées, absences et compétences valables pendant tout le service.</Feature>
            <Feature icon={CalendarCheck} title="Des changements maîtrisés" tone="solar">Scénarios à nommer, retrouver et archiver. Ajustements des services encore à venir, alertes de repos ou de volume et exceptions justifiées.</Feature>
          </div>
        </div>
      </section>
      <section id="pointage" className={`${sectionClass} border-y border-line bg-sunken`} aria-labelledby="pointage-title">
        <div className="mx-auto grid max-w-[88rem] items-center gap-10 lg:grid-cols-[0.8fr_1.2fr] lg:gap-14">
          <div className="max-w-xl"><Eyebrow>Suivre la journée</Eyebrow><h2 id="pointage-title" className={headingClass}>La badgeuse fait partie de Tempo.</h2><p className="mt-5 leading-relaxed text-muted sm:text-lg">Chacun pointe depuis son compte : entrée, pause, reprise et sortie. Le responsable retrouve les journées à examiner et un suivi d’équipe actualisé.</p>
            <ul className="mt-7 space-y-5">
              <Detail title="Corriger avec les faits sous les yeux">Les événements enregistrés préremplissent la proposition. La comparaison avant/après montre ce qui change avant transmission.</Detail>
              <Detail title="Lire les heures sur la durée">Bilans semaine ou mois, individuels ou d’équipe : temps prévu, réalisé, pauses et écarts, avec les journées validées clairement distinguées.</Detail>
              <Detail title="Accompagner les services de nuit">Services traversant minuit et changements d’heure pris en compte. Des rappels internes de sortie oubliée peuvent être activés après un service publié.</Detail>
            </ul>
          </div>
          <Capture light={attendanceLight} dark={attendanceDark} label="Badgeuse · pointages et suivi de la journée" alt="Badgeuse personnelle Tempo avec les événements de pointage et les informations de la journée." />
        </div>
      </section>
      <section id="continuite" className={sectionClass} aria-labelledby="continuite-title">
        <div className="mx-auto max-w-[80rem]">
          <div className="max-w-3xl"><Eyebrow>Garder le fil entre les équipes</Eyebrow><h2 id="continuite-title" className={headingClass}>Les horaires changent.<br />Les informations restent.</h2><p className="mt-5 max-w-2xl leading-relaxed text-muted sm:text-lg">Un départ en congé, un remplacement ou une fin de service : Tempo aide à préparer la suite et garde la trace des décisions.</p></div>
          <div id="nouveautes" className="mt-10 grid scroll-mt-24 gap-5 md:grid-cols-2 lg:grid-cols-4">
            <Feature icon={BookOpenCheck} title="Cahier de relève">Consignes, incidents et actions à reprendre. Chaque publication conserve sa version et les confirmations explicites de lecture.</Feature>
            <Feature icon={Users} title="Remplacements et équité" tone="success">Comparez les personnes disponibles, leurs compétences et leur charge. Les échanges suivent l’accord du collègue puis la décision du responsable.</Feature>
            <Feature icon={ClipboardCheck} title="Compétences à jour" tone="solar">Périodes de validité, renouvellements à suivre et historique des qualifications. La préparation du planning tient compte des dates renseignées.</Feature>
            <Feature icon={CalendarDays} title="Congés et relais" tone="coral">Calendrier partagé, demandes, soldes et pré-validations. La couverture et les relais aident à préparer les absences avec l’équipe.</Feature>
          </div>
          <div className="mt-6 flex flex-col gap-3 rounded-card border border-line bg-sunken p-5 sm:flex-row sm:items-center sm:gap-5"><LayoutDashboard className="h-6 w-6 shrink-0 text-primary-ink" aria-hidden /><p className="text-sm leading-relaxed text-muted"><strong className="font-semibold text-fg">Un espace personnel, une vue pour piloter.</strong> Chacun retrouve ses horaires et ses demandes. Les responsables disposent du planning, du suivi d’équipe et des décisions qui les concernent.</p></div>
        </div>
      </section>
      <section id="configuration" className={`${sectionClass} border-y border-line bg-raised`} aria-labelledby="configuration-title">
        <div className="mx-auto grid max-w-[88rem] items-center gap-10 lg:grid-cols-[1.2fr_0.8fr] lg:gap-14">
          <div className="order-2 min-w-0 lg:order-1"><Capture light={setupLight} dark={setupDark} label="Configuration d’équipe · les outils utiles, au choix" alt="Configuration guidée de Tempo pour choisir les fonctionnalités utilisées par une équipe." /></div>
          <div className="order-1 max-w-xl lg:order-2"><Eyebrow>Configurer, équipe par équipe</Eyebrow><h2 id="configuration-title" className={headingClass}>Activez ce qui vous sert.</h2><p className="mt-5 leading-relaxed text-muted sm:text-lg">Pointage, congés, rotations, échanges, relève… L’entreprise choisit les fonctions disponibles. Chaque équipe utilise celles qui correspondent à son fonctionnement.</p>
            <ol className="mt-7 space-y-4">{[
              ['Choisir les outils', 'Un profil prépare les choix ; vous les relisez avant de les enregistrer.'],
              ['Définir les horaires', 'Les règles, cycles et affectations s’appliquent à la date choisie.'],
              ['Vérifier la configuration', 'Le parcours guidé réunit outils, horaires, affectations et badgeuse.'],
            ].map(([label, detail], index) => <li key={label} className="flex gap-3"><span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-primary-soft text-xs font-semibold text-primary-ink">{index + 1}</span><div><h3 className="font-semibold">{label}</h3><p className="mt-1 text-sm leading-relaxed text-muted">{detail}</p></div></li>)}</ol>
            <p className="mt-7 border-t border-line pt-5 text-sm leading-relaxed text-muted">Désactiver une fonction conserve les historiques. Le parcours de configuration prévient avant de quitter une saisie non enregistrée.</p>
          </div>
        </div>
      </section>
      <section id="confiance" className={sectionClass} aria-labelledby="confiance-title">
        <div className="mx-auto max-w-[80rem]">
          <div className="flex flex-col justify-between gap-5 lg:flex-row lg:items-end"><div><Eyebrow>Un cadre commun</Eyebrow><h2 id="confiance-title" className="max-w-2xl text-balance text-3xl font-bold tracking-tight sm:text-4xl">Chacun retrouve ce qui le concerne.</h2></div><p className="max-w-md text-sm leading-relaxed text-muted">Des accès selon les responsabilités et un historique pour comprendre les changements.</p></div>
          <div className="mt-9 grid gap-7 sm:grid-cols-2 lg:grid-cols-4">{[
            { icon: EyeOff, label: 'Motifs privés', detail: 'Le calendrier partagé montre les absences ; leurs motifs restent réservés aux personnes autorisées.' },
            { icon: ShieldCheck, label: 'Droits par responsabilité', detail: 'Les rôles, les comptes et les périmètres d’équipe déterminent les actions accessibles.' },
            { icon: History, label: 'Historique conservé', detail: 'Corrections, publications, lectures et modifications importantes restent traçables.' },
            { icon: Palette, label: 'À votre façon', detail: 'Ordinateur ou mobile, mode clair ou sombre, messagerie et moments d’équipe selon les options choisies.' },
          ].map(({ icon: Icon, label, detail }) => <article key={label} className="min-w-0 border-t border-line pt-5"><Icon className="h-5 w-5 text-primary-ink" aria-hidden /><h3 className="mt-3 text-sm font-semibold">{label}</h3><p className="mt-2 text-sm leading-relaxed text-muted">{detail}</p></article>)}</div>
        </div>
      </section>
      <section className="px-4 pb-16 sm:px-6 sm:pb-24 lg:px-8">
        <div className="mx-auto grid max-w-[80rem] items-center gap-7 rounded-panel border border-primary/25 bg-primary-soft p-7 sm:p-12 lg:grid-cols-[1fr_auto]">
          <div><h2 className="text-balance text-3xl font-bold tracking-tight sm:text-4xl">Toute l’équipe dans le même tempo.</h2><p className="mt-4 max-w-xl leading-relaxed text-muted">Retrouvez votre espace ou demandez un accès à votre organisation. Les nouveaux comptes sont validés par un administrateur.</p></div><div className="flex flex-col gap-3"><Link href="/login" className={primaryLink}>Accéder à Tempo<ArrowRight className="h-4 w-4" aria-hidden /></Link><Link href="/demande-compte" className={secondaryLink}>Demander un accès</Link></div>
        </div>
      </section>
    </main>
    <footer className="border-t border-line px-4 py-8 sm:px-6 lg:px-8"><div className="mx-auto flex max-w-[80rem] flex-col items-center justify-between gap-5 sm:flex-row"><Link href="/" className="flex items-center gap-2.5 font-bold" aria-label="Tempo — accueil"><TempoLogo className="h-7 w-7" />Tempo</Link><p className="text-center text-xs text-faint">Planning · Pointage · Gestion d’équipe</p><div className="flex flex-wrap justify-center gap-x-5 text-sm text-muted"><Link href="/login" className="min-h-11 content-center hover:text-fg">Se connecter</Link><Link href="/demande-compte" className="min-h-11 content-center hover:text-fg">Demander un accès</Link><LegalTextLinks links={legalLinks} className="gap-x-5" linkClassName="inline-flex min-h-11 items-center" /></div></div></footer>
  </div>;
}
