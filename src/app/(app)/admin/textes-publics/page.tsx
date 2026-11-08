import type { Metadata } from 'next';
import Link from 'next/link';
import { Alert, Card, PageHeader, Pill } from '@/components/ui';
import { formatInstant } from '@/lib/format-instant';
import { requirePagePermission } from '@/server/page-guards';
import { db } from '@/server/db';
import { LEGAL_TEXT_KINDS, LEGAL_TEXT_PAGES, legalTextHref, readLegalTexts, type LegalTextKind } from '@/server/domain/legal-texts';
import { LegalTextForm } from './legal-text-form';

export const metadata: Metadata = { title: 'Confidentialité et accessibilité' };

const FORM_COPY: Record<LegalTextKind, { label: string; description: string; placeholder: string }> = {
  privacy: {
    label: 'Information sur les données personnelles',
    description: 'Page /confidentialite, liée depuis la vitrine, le profil, la badgeuse et le formulaire de demande de compte.',
    placeholder: '## Responsable du traitement\nNom et coordonnées de l’organisation : …\nContact pour les données personnelles : …\n\n## Données traitées et finalités\n- …\n\n## Durées de conservation\n…\n\n## Vos droits\nComment contacter le référent : …\n[Libellé du lien](https://adresse)',
  },
  accessibility: {
    label: 'Déclaration d’accessibilité',
    description: 'Page /accessibilite, liée depuis la vitrine, le profil et le formulaire de demande de compte.',
    placeholder: '## État de conformité\nÉtat fondé sur l’audit réalisé, ou absence d’audit : …\n\n## Contenus non accessibles\n…\n\n## Retour d’information et contact\nOrganisation et contact pour signaler une difficulté : …\n\n## Voies de recours\n…\n[Libellé du lien](https://adresse)',
  },
};

// Constat R3 : l'administration saisit les deux textes publics. Aucun texte
// n'est fourni par Tempo ; sans saisie, ni page ni lien.
export default async function PublicTextsPage() {
  const admin = await requirePagePermission('user.manage');
  const organization = await db.organization.findUniqueOrThrow({
    where: { id: admin.organizationId },
    select: { slug: true, timezone: true, settings: true },
  });
  const texts = readLegalTexts(organization.settings);
  return (
    <div className="space-y-5">
      <PageHeader
        backHref="/admin"
        backLabel="Administration"
        title="Confidentialité et accessibilité"
        subtitle="Les textes publics de votre organisation. Une page et ses liens n’apparaissent qu’une fois le texte enregistré."
      />
      <Alert level="info" title="Tempo ne fournit aucun texte par défaut">
        Ces textes engagent votre organisation : rédigez-les et faites-les valider par la personne responsable (direction, délégué à la protection des données, référent accessibilité). Tempo les affiche tels quels, sans en vérifier le contenu.
      </Alert>
      {LEGAL_TEXT_KINDS.map((kind) => {
        const text = texts[kind];
        const copy = FORM_COPY[kind];
        return (
          <Card key={kind} className="space-y-4" aria-labelledby={`texte-${kind}`}>
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0">
                <h2 id={`texte-${kind}`} className="font-semibold">{LEGAL_TEXT_PAGES[kind].title}</h2>
                <p className="mt-1 text-sm text-muted">{copy.description}</p>
              </div>
              {text ? <Pill tone="success">Publié</Pill> : <Pill>Non publié</Pill>}
            </div>
            {text
              ? <p className="text-sm text-muted">Dernière mise à jour : {formatInstant(text.updatedAt, organization.timezone, 'long')} · <Link href={legalTextHref(kind, organization.slug)} className="font-medium text-primary-ink underline underline-offset-2">voir la page publique</Link></p>
              : <p className="text-sm text-muted">Aucune page ni aucun lien n’est affiché pour ce texte.</p>}
            <LegalTextForm kind={kind} label={copy.label} initialBody={text?.body ?? ''} placeholder={copy.placeholder} />
          </Card>
        );
      })}
    </div>
  );
}
