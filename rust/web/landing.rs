//! La présentation publique est un choix de l’exploitant.
//! Seules les six captures réalisées sur une équipe fictive sont publiques.
use super::*;
use axum::response::Html;
use maud::{DOCTYPE, Markup, html};

fn capture(base: &str, label: &str, desc: &str) -> Markup {
    let url = format!("/screenshots/{base}-dark.jpg");
    html! {
        figure{
            figcaption{span.dot{} (label)}
            div.frame tabindex="0" role="region" aria-label=(desc){
                img data-capture=(base) alt=(desc) width="1440" height="900" src=(&url);
            }
        }
    }
}
pub(super) fn page() -> Response {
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
                a.skip href="#contenu"{"Aller au contenu"}
                header{
                    nav aria-label="Navigation principale"{
                        a.brand href="/" aria-label="Tempo — accueil"{ img src="/icon.svg" width="38" height="38" alt="";"Tempo"}
                        div.chapters{
                            @for (id,name) in [("planning","Planning"),("pointage","Pointage"),("continuite","Continuité"),("configuration","Configuration")] {
                                a href=(format!("#{id}")){(name)}
                            }
                        }
                        (pages::toggle())
                        a.login href="/login"{"Se connecter"}
                        a.tempo-primary href="/demande-compte"{"Demander un accès"}
                    }
                }
                main id="contenu"{
                    section id="produit"{
                        div.intro{
                            div{small{"Le quotidien de vos équipes"}h1{"Vos équipes," br; span{"au bon rythme."}}}
                            div{p{"Préparez les horaires, suivez les heures travaillées et organisez les absences. Chacun retrouve son planning et les consignes de son équipe."}
                                div.buttons{a.tempo-primary href="/login"{"Accéder à Tempo"} a href="#ecrans"{"Voir les écrans"}}
                            }
                        }
                        div id="ecrans"{(capture("team-planning","Planning d’équipe","Planning publié, horaires, repos et postes de l’équipe Horizon"))}
                    }
                    section id="planning"{
                        small{"Préparer les horaires"}
                        h2{"Du cycle au planning publié."}
                        div.points{
                            div{h3{"Organisez les rotations"}p{"Définissez les postes et les jours de repos pour chaque équipe. Affectez les personnes à leur cycle à partir d’une date précise."}}
                            div{h3{"Vérifiez la couverture"}p{"Simulez les horaires avant publication. Repérez les postes à pourvoir, les compétences manquantes et les temps de repos à préserver."}}
                            div{h3{"Gérez les changements"}p{"Examinez les demandes de congés et les échanges de poste en tenant compte des personnes disponibles."}}
                        }
                    }
                    section.split id="pointage"{
                        div{small{"Suivre la journée"} h2{"La badgeuse fait partie de Tempo."}
                            p{"Signalez votre arrivée, vos pauses et votre départ. Vous pouvez vérifier le temps enregistré et demander une correction."}
                            p{"Les responsables retrouvent les écarts à examiner et les relevés de leur équipe."}
                        }
                        (capture("attendance","Badgeuse","Arrivée et temps de travail du jour"))
                    }
                    section id="continuite"{
                        small{"Garder le fil entre les équipes"} h2{"Les consignes suivent la relève."}
                        div.points id="nouveautes"{
                            div{h3{"Relais de congés"}p{"Désignez la personne qui vous remplace. Elle reçoit les consignes et confirme sa prise de relais."}}
                            div{h3{"Cahier de relève"}p{"Transmettez les informations utiles aux personnes qui prennent le poste suivant."}}
                            div{h3{"Présences"}p{"Consultez les horaires et les absences sur une même grille, selon vos droits."}}
                        }
                    }
                    section.split id="configuration"{
                        div{small{"Configurer chaque équipe"} h2{"Activez ce qui vous sert."}
                           p{"Une équipe travaille en rotation et une autre suit des horaires fixes. Chacune peut utiliser ses propres règles de planning, de pointage et de validation."}}
                        (capture("team-setup","Configuration d’équipe","Choix des outils de planning pour une équipe"))
                    }
                    section id="confiance"{
                        small{"Un cadre commun"} h2{"Des droits adaptés à chaque rôle."}
                        p{"Les comptes sont validés par votre organisation. Les responsables disposent des informations nécessaires à leur équipe et les motifs privés restent protégés."}
                        div.buttons{a.tempo-primary href="/login"{"Accéder à Tempo"}a href="/demande-compte"{"Demander un accès"}}
                    }
                }
                footer{a href="#produit"{"Tempo"} a href="/confidentialite"{"Confidentialité"} a href="/accessibilite"{"Accessibilité"}}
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
