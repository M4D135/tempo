use super::*;
use maud::html;
const KEYS: &[&str] = &[
    "user.manage",
    "role.manage",
    "team.manage",
    "coverage.rule.manage.assigned",
    "type.manage",
    "policy.manage",
    "holiday.manage",
    "period.manage",
    "skill.manage",
    "account.manage",
    "export.all",
    "audit.view",
    "balance.adjust",
    "balance.allocate",
    "leaveperiod.manage",
    "leaverules.manage",
    "departureorder.manage",
    "leaveentitlement.manage",
    "leaveentitlement.decide",
    "accrual.manage",
    "retention.manage",
    "calendar.event.config",
    "daily-message.manage.team",
    "daily-message.manage.all",
];
pub(super) fn allowed(permissions: &std::collections::HashSet<&str>) -> bool {
    KEYS.iter().any(|k| permissions.contains(k))
}
pub(super) async fn page(State(app): State<App>, Extension(u): Extension<Option<User>>) -> Result<Response> {
    let u = match pages::signed(u) {
        Ok(u) => u,
        Err(r) => return Ok(r.into_response()),
    };
    let c = &app.config;
    let p = acl::permissions(c, &u).await?;
    if !allowed(&p) {
        return Err(Problem::denied("Accès réservé à l’administration."));
    }
    let founder=sqlx::query_scalar::<_,bool>(r#"SELECT "isSuperAdmin" FROM "User" WHERE id=$1 AND "organizationId"=$2 AND status='ACTIVE' AND "deletedAt" IS NULL"#).bind(&u.id).bind(&u.org).fetch_one(&c.pool).await?;
    let banner = jobalerts::load_job_health_banner(&c.pool, &u, chrono::Utc::now()).await;
    let today = chrono::Utc::now().with_timezone(&u.zone).date_naive().to_string();
    let (active,inactive,teams,pending,absences,requests) = sqlx::query_as::<_,(i64,i64,i64,i64,i64,i64)>(r#"
        SELECT count(*) FILTER(WHERE status='ACTIVE'), count(*) FILTER(WHERE status<>'ACTIVE'),
        (SELECT count(*) FROM "Team" WHERE "organizationId"=$1 AND active),
        (SELECT count(*) FROM "LeaveRequest" WHERE "organizationId"=$1 AND status IN ('PENDING','CANCELLATION_PENDING')),
        (SELECT count(*) FROM "LeaveRequest" WHERE "organizationId"=$1 AND status='APPROVED' AND "startDate"<=$2 AND "endDate">=$2),
        (SELECT count(*) FROM "AccountRequest" WHERE "organizationId"=$1 AND status='PENDING')
        FROM "User" WHERE "organizationId"=$1"#).bind(&u.org).bind(today).fetch_one(&c.pool).await?;
    let exports = navigation::current(|p| p.home.personal["exports"]).unwrap_or(false);
    let any = |keys: &[&str]| keys.iter().any(|k| p.contains(*k));
    let all = |keys: &[&str]| keys.iter().all(|k| p.contains(*k));
    let count = if requests > 0 { format!("{requests} en attente") } else { "Aucune en attente".to_owned() };
    let links = [
        (
            "Règles",
            "/admin/fonctionnalites",
            "Fonctionnalités",
            "Outils activés pour l’entreprise et chaque équipe",
            "SlidersHorizontal",
            any(&["user.manage", "team.manage", "coverage.rule.manage.assigned"]),
        ),
        ("Personnel", "/admin/comptes", "Demandes de compte", count.as_str(), "UserPlus", p.contains("account.manage")),
        (
            "Personnel",
            "/admin/utilisateurs",
            "Utilisateurs",
            "Comptes, rôles, rattachements",
            "Users",
            all(&["user.manage", "role.manage"]),
        ),
        (
            "Personnel",
            "/admin/roles",
            "Rôles & permissions",
            "Profils d’accès et matrice",
            "KeyRound",
            any(&["role.manage"]),
        ),
        (
            "Personnel",
            "/admin/equipes",
            "Équipes",
            "Horaires, cycles, postes et responsables",
            "CheckSquare",
            any(&["team.manage"]),
        ),
        (
            "Personnel",
            "/admin/sites",
            "Sites & agences",
            "Adresses, carte et calendriers par site",
            "Users",
            any(&["team.manage"]),
        ),
        (
            "Personnel",
            "/admin/sso",
            "Connexion SSO",
            "Fédération OIDC activable sans redéploiement",
            "KeyRound",
            any(&["user.manage"]),
        ),
        (
            "Personnel",
            "/admin/identite",
            "Identité commune",
            "Comptes partagés entre environnement principal et environnement de test",
            "KeyRound",
            all(&["user.manage", "role.manage"]),
        ),
        (
            "Personnel",
            "/admin/competences",
            "Compétences critiques",
            "Référents et minimums de couverture",
            "Users",
            any(&["skill.manage"]),
        ),
        (
            "Congés",
            "/admin/soldes",
            "Soldes",
            "Grand livre et ajustements",
            "Wallet",
            any(&["balance.adjust", "balance.allocate"]),
        ),
        (
            "Congés",
            "/admin/cloture",
            "Clôture annuelle",
            "Reports et expirations de soldes",
            "Archive",
            all(&["balance.adjust", "balance.allocate"]),
        ),
        (
            "Congés",
            "/admin/periode-conges",
            "Période CP & acquisitions",
            "Exercice, acquisition mensuelle et projections",
            "Archive",
            any(&["leaveperiod.manage", "accrual.manage"]),
        ),
        (
            "Congés",
            "/admin/recharges",
            "Programmes de recharge",
            "Crédits récurrents planifiés, OFF par défaut, activables depuis l’app",
            "RefreshCw",
            all(&["accrual.manage", "balance.allocate"]),
        ),
        (
            "Congés",
            "/admin/regles-conges",
            "Règles de congés applicables",
            "Report maladie, fractionnement, ordre des départs",
            "ScrollText",
            any(&["leaverules.manage"]),
        ),
        (
            "Congés",
            "/admin/ordre-departs",
            "Ordre des départs",
            "Décisions humaines et information individuelle",
            "ScrollText",
            any(&["departureorder.manage"]),
        ),
        (
            "Congés",
            "/admin/droits",
            "Dossiers de droits",
            "Report maladie et fractionnement à décision humaine",
            "ScrollText",
            any(&["leaveentitlement.manage", "leaveentitlement.decide"]),
        ),
        (
            "Règles",
            "/admin/types",
            "Types & politiques",
            "Règles de chaque type d’absence",
            "Shield",
            any(&["type.manage", "policy.manage"]),
        ),
        (
            "Règles",
            "/admin/badgeuses",
            "Badgeuse",
            "Activation, horaires et règles datées par équipe",
            "CheckSquare",
            any(&["team.manage", "coverage.rule.manage.assigned"]),
        ),
        (
            "Règles",
            "/admin/continuite",
            "Continuité d’activité",
            "Seuils de présence de mes activités",
            "CheckSquare",
            any(&["coverage.rule.manage.assigned"]),
        ),
        (
            "Règles",
            "/admin/evenements",
            "Événements du calendrier",
            "Types, couleurs et options de rappel",
            "CalendarCog",
            any(&["calendar.event.config"]),
        ),
        (
            "Règles",
            "/admin/ambiances",
            "Ambiances & célébrations",
            "Apparence, anniversaires et décors",
            "RadioTower",
            any(&["daily-message.manage.team", "daily-message.manage.all", "user.manage"]),
        ),
        (
            "Règles",
            "/admin/messages-du-jour",
            "Messages du jour",
            "Catalogue et configuration par équipe",
            "RadioTower",
            any(&["daily-message.manage.team", "daily-message.manage.all"]),
        ),
        ("Règles", "/admin/feries", "Jours fériés", "Calendriers par site", "CalendarOff", any(&["holiday.manage"])),
        (
            "Règles",
            "/admin/periodes",
            "Périodes sensibles",
            "Gels, mises en production, clôtures",
            "CalendarOff",
            any(&["period.manage"]),
        ),
        (
            "Données",
            "/admin/import-utilisateurs",
            "Import utilisateurs (Excel)",
            "Création de comptes depuis un classeur, avec aperçu avant application",
            "Users",
            all(&["user.manage", "role.manage"]),
        ),
        (
            "Données",
            "/admin/import-planning",
            "Import du planning (Excel)",
            "Reprise initiale des personnes et des absences d’un planning, avec aperçu avant enregistrement",
            "FileSpreadsheet",
            all(&["user.manage", "role.manage", "request.approve.any"]),
        ),
        (
            "Données",
            "/admin/rapprochement-excel",
            "Vérifier un ancien planning Excel",
            "Comparaison ponctuelle, sans import de congés ni de soldes",
            "FileSpreadsheet",
            any(&["export.all"]) && any(&["calendar.view.team", "calendar.view.all"]),
        ),
        (
            "Données",
            "/admin/exports",
            "Exports",
            "CSV et ICS, journalisés",
            "FileDown",
            any(&["export.all"]) && exports,
        ),
        (
            "Données",
            "/admin/documentation",
            "Documentation",
            "Guides, architecture, sécurité, runbook",
            "ScrollText",
            any(&["audit.view"]),
        ),
        ("Données", "/admin/audit", "Journal d’audit", "Qui a fait quoi, quand", "ScrollText", any(&["audit.view"])),
        (
            "Données",
            "/admin/notifications",
            "Livraison des notifications",
            "État des emails, reprises et échecs",
            "Mail",
            any(&["user.manage"]),
        ),
        (
            "Données",
            "/admin/textes-publics",
            "Confidentialité et accessibilité",
            "Textes publics de l’organisation, sans texte par défaut",
            "ScrollText",
            any(&["user.manage"]),
        ),
        (
            "Données",
            "/admin/retention",
            "Rétention RGPD",
            "Purge des données obsolètes, durées CNIL",
            "Trash2",
            any(&["retention.manage"]),
        ),
    ];
    Ok(pages::layout(
        "Administration",
        html! {
            h1{"Administration"} p{"Configuration de Tempo et supervision."}
            @if let Ok(Some(ref health))=banner{
                @for item in &health.alerts{
                    section{h2{(&item.title)} p{(&item.detail)} p{(&item.action)}}
                }
            }
            @if banner.is_err()||matches!(banner,Ok(Some(ref h)) if h.unavailable){
               p role="alert"{"Le suivi des tâches est indisponible."}
            }
            @if founder{
                section.admin-tasks{a href="/admin/taches"{"Tâches automatiques"}
                    p{"Activer ou désactiver les sauvegardes, la maintenance et les traitements planifiés."}}
                p{a href="/admin/systeme"{"Remise à zéro de l’environnement"}" — préparation exceptionnelle, sans effacement depuis cette page."}
            }
            div.admin-stats{
                @for (label,value) in [("Collaborateurs",active),("Équipes",teams),("Demandes à traiter",pending),("Absents aujourd’hui",absences)]{
                    section{small{(label)} strong.pending[label=="Demandes à traiter" && value>0]{(value)}
                        @if label=="Collaborateurs"&&inactive>0{p{(inactive)" désactivé" @if inactive>1{"s"}}}
                    }
                }
            }
            div.admin-groups{
                @for (title,details) in [("Personnel","Comptes, responsabilités et organisation."),("Congés","Soldes, exercices et clôtures."),("Règles","Politiques et contraintes du calendrier."),("Données","Import initial, vérifications, exports et traçabilité.")]{
                    @if links.iter().any(|l|l.0==title&&l.5){
                        div{
                            h2{(title)}p{(details)}
                            @for (group,path,label,desc,icon,visible) in links{
                                @if visible && group==title {
                                    a href=(path){
                                        span{(icons::icon(icon))}
                                        div{div.admin-label{(label) @if path=="/admin/comptes"&&requests>0{b{(requests)}}} p{(desc)}}
                                        (icons::icon("ArrowRight"))
                                    }
                                }
                            }
                        }
                    }
                }
            }
        },
        true,
    ))
}
