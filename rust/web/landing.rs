//! La présentation publique est un choix de l’exploitant.
//! Seules les six captures réalisées sur une équipe fictive sont publiques.
use super::icons::icon;
use super::*;
use axum::response::Html;
use maud::{DOCTYPE, Markup, html};

fn capture(base: &str, label: &str, desc: &str) -> Markup {
    let url = format!("/screenshots/{base}-dark.jpg");
    html! {
        figure{
            div.shot-window{
                div.shotlabel{span.dot{} (label)}
                div.frame tabindex="0" role="region" aria-label=(format!("{label}. Faites défiler horizontalement pour explorer l’écran.")){
                    img data-capture=(base) alt=(desc) width="1440" height="900" src=(&url);
                }
            }
            figcaption{"Écran de Tempo · données fictives"}
        }
    }
}
pub(super) fn page(org: Option<&legal::Organization>) -> Response {
    Html(html!{
        (DOCTYPE)
        html lang="fr" data-scheme="dark" data-theme=(appearance::current().color) data-font=(appearance::current().font) {
            head{
                meta charset="utf-8";
                meta name="viewport" content="width=device-width, initial-scale=1";
                meta name="description" content="Planifiez les horaires de l’équipe, suivez les présences et organisez les congés dans Tempo.";
                title{"Tempo — Planning, pointage et gestion d’équipe"}
                (pages::assets())
            }
            body.landing{
                div.glow aria-hidden="true"{}
                a.skip href="#contenu"{"Aller au contenu"}
                header{
                    nav aria-label="Navigation principale"{
                        a.brand href="/" aria-label="Tempo — accueil"{ (pages::logo("tempo-landing",32))span{"Tempo" small{"Gestion d’équipe"}}}
                        div.chapters{
                            @for (id,name) in [("planning","Planning"),("pointage","Pointage"),("continuite","Continuité"),("configuration","Configuration")] {
                                a href=(format!("#{id}")){(name)}
                            }
                        }
                        div.entry-actions{(pages::toggle())
                        a.login href="/login" aria-label="Se connecter"{(icon("LogIn")) span{"Connexion"}}
                        a.tempo-primary href="/demande-compte"{"Demander un accès"}}
                    }
                }
                main id="contenu"{
                    section id="produit"{
                        div.intro{
                            div{small{"Le quotidien de vos équipes"}h1{"Vos équipes," span{"au bon rythme."}}}
                            div{p{"Planning, pointage et continuité d’équipe, au même endroit. Du bureau aux rotations de nuit, Tempo relie les horaires prévus, les heures réalisées et les décisions du responsable."}
                                div.buttons{a.tempo-primary href="/login"{"Accéder à Tempo" (icon("ArrowRight"))} a href="#ecrans"{"Voir les écrans" (icon("ChevronRight"))}}
                            }
                        }
                        div.rhythms aria-label="Organisations prises en charge"{span{"Horaires de bureau"} span{"Équipes en 2×8"} span{"Équipes en 3×8"} span{"Cycles sur mesure"}}
                        div id="ecrans"{(capture("team-planning","Planning d’équipe · cycles et services publiés","Planning d’équipe Tempo avec plusieurs personnes, repos et services de nuit."))}
                    }
                    section id="planning"{
                        small{"Préparer les horaires"} h2{"Un planning qui suit" " " "votre organisation."} p{"Définissez vos cycles, affectez les personnes et préparez plusieurs scénarios. La simulation montre les besoins de couverture et les points à examiner avant de publier les horaires."}
                        div.points{
                            div{h3{"Des rythmes propres à chaque équipe"}p{"Horaires de bureau, cycles nommés, groupes de rotation et affectations datées. Chaque groupe peut commencer à un jour différent du cycle."}}
                            div{h3{"La couverture, à l’heure près"}p{"Besoins d’effectifs par date et plage horaire, pauses positionnées, absences et compétences valables pendant tout le service."}}
                            div{h3{"Des changements maîtrisés"}p{"Scénarios à nommer, retrouver et archiver. Ajustements des services encore à venir, alertes de repos ou de volume et exceptions justifiées."}}
                        }
                    }
                    section.split id="pointage"{
                        div{small{"Suivre la journée"} h2{"La badgeuse fait partie de Tempo."} p{"Chacun pointe son entrée, sa pause, sa reprise et sa sortie depuis son compte. Le responsable retrouve les journées à examiner et un suivi d’équipe actualisé."}
                            div{h3{"Corriger avec les faits sous les yeux"}p{"Les événements enregistrés préremplissent la proposition. La comparaison avant/après montre ce qui change avant transmission."}}
                            div{h3{"Lire les heures sur la durée"}p{"Les bilans individuels ou d’équipe indiquent le temps prévu et réalisé, les pauses et les écarts par semaine ou par mois. Les journées validées sont clairement distinguées."}}
                            div{h3{"Accompagner les services de nuit"}p{"Services traversant minuit et changements d’heure pris en compte. Des rappels internes de sortie oubliée peuvent être activés après un service publié."}}
                        }
                        (capture("attendance","Badgeuse · pointages et suivi de la journée","Badgeuse personnelle Tempo avec les événements de pointage et les indicateurs de la journée."))
                    }
                    section id="continuite"{
                        small{"Garder le fil entre les équipes"} h2{"Les horaires changent." br; "Les informations restent."} p{"Lors d’un départ en congé, d’un remplacement ou d’une fin de service, Tempo aide à préparer la suite et garde la trace des décisions."}
                        div.points id="nouveautes"{
                            div{h3{"Cahier de relève"}p{"Consignes, incidents et actions à reprendre. Chaque publication conserve sa version et les confirmations explicites de lecture."}}
                            div{h3{"Remplacements et équité"}p{"Comparez les personnes disponibles, leurs compétences et leur charge. Les échanges suivent l’accord du collègue puis la décision du responsable."}}
                            div{h3{"Compétences à jour"}p{"Périodes de validité, renouvellements à suivre et historique des qualifications. La préparation du planning tient compte des dates renseignées."}}
                            div{h3{"Congés et relais"}p{"Calendrier partagé, demandes, soldes et pré-validations. La couverture et les relais aident à préparer les absences avec l’équipe."}}
                        }
                        p{"Un espace personnel, une vue pour piloter. Chacun retrouve ses horaires et ses demandes. Les responsables disposent du planning, du suivi d’équipe et des décisions qui les concernent."}
                    }
                    section.split id="configuration"{
                        div{small{"Configurer, équipe par équipe"} h2{"Activez ce qui vous sert."} p{"Pointage, congés, rotations, échanges, relève… L’entreprise choisit les fonctions disponibles. Chaque équipe utilise celles qui correspondent à son fonctionnement."}
                            ol{
                            li{h3{"Choisir les outils"}p{"Un profil prépare les choix. Vous les relisez avant de les enregistrer."}}
                            li{h3{"Définir les horaires"}p{"Les règles, cycles et affectations s’appliquent à la date choisie."}}
                            li{h3{"Vérifier la configuration"}p{"Le parcours guidé réunit outils, horaires, affectations et badgeuse."}}
                            }
                            p{"Désactiver une fonction conserve les historiques. Le parcours de configuration prévient avant de quitter une saisie non enregistrée."}
                        }
                        (capture("team-setup","Configuration d’équipe · les outils utiles, au choix","Choix des outils de planning pour une équipe."))
                    }
                    section id="confiance"{
                        small{"Un cadre commun"} h2{"Chacun retrouve ce qui le concerne."} p{"Des accès selon les responsabilités et un historique pour comprendre les changements."}
                        div.points{
                            div{h3{"Motifs privés"}p{"Le calendrier partagé montre les absences. Leurs motifs restent réservés aux personnes autorisées."}}
                            div{h3{"Droits par responsabilité"}p{"Les rôles, les comptes et les périmètres d’équipe déterminent les actions accessibles."}}
                            div{h3{"Historique conservé"}p{"Corrections, publications, lectures et modifications importantes restent traçables."}}
                            div{h3{"À votre façon"}p{"Ordinateur ou mobile, mode clair ou sombre, messagerie et moments d’équipe selon les options choisies."}}
                        }
                    }
                    section.invite{
                        div{h2{"Toute l’équipe dans le même tempo."} p{"Retrouvez votre espace ou demandez un accès à votre organisation. Les nouveaux comptes sont validés par un administrateur."}}
                        div.buttons{a.tempo-primary href="/login"{"Accéder à Tempo" (icon("ArrowRight"))}a href="/demande-compte"{"Demander un accès"}}
                    }
                }
                footer{
                    a.brand href="/" aria-label="Tempo — accueil"{img src="/icon.svg" width="28" height="28" alt="";"Tempo"}
                    p{"Planning · Pointage · Gestion d’équipe"}
                    a href="/login"{"Se connecter"} a href="/demande-compte"{"Demander un accès"}
                    @if let Some(o)=org{ (legal::links(o)) }
                }
            }
        }
    }.into_string()).into_response()
}
pub(super) fn image(name: &str) -> Option<&'static [u8]> {
    macro_rules! images{($($file:literal),*)=>{match name{$($file=>Some(&include_bytes!(concat!("../../public/screenshots/",$file))[..])),*,_=>None}}}
    images!(
        "team-planning-dark.jpg",
        "team-planning-light.jpg",
        "attendance-light.jpg",
        "attendance-dark.jpg",
        "team-setup-light.jpg",
        "team-setup-dark.jpg"
    )
}
