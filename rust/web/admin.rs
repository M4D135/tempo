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
    Ok(pages::layout(
        "Administration",
        html! {
            h1{"Administration"}
            @if p.contains("user.manage") && p.contains("role.manage"){p{a href="/admin/utilisateurs"{"Utilisateurs"}}p{a href="/admin/identite"{"Identité commune"}}p{a href="/admin/import-utilisateurs"{"Importer des utilisateurs"}}}
            @if p.contains("user.manage") && p.contains("role.manage") && p.contains("request.approve.any"){p{a href="/admin/import-planning"{"Reprendre un planning Excel"}}}
            @if p.contains("daily-message.manage.all") || p.contains("daily-message.manage.team"){p{a href="/admin/messages-du-jour"{"Messages du jour"}}}
            @if p.contains("user.manage") || p.contains("daily-message.manage.all") || p.contains("daily-message.manage.team"){p{a href="/admin/ambiances"{"Modules et ambiances"}}}
            @if p.contains("type.manage") || p.contains("policy.manage"){p{a href="/admin/types"{"Types et politiques"}}}
            @if p.contains("balance.adjust") || p.contains("balance.allocate"){p{a href="/admin/soldes"{"Gestion des soldes"}}}
            @if p.contains("balance.allocate") && p.contains("accrual.manage"){p{a href="/admin/recharges"{"Recharges programmées"}}}
            @if p.contains("role.manage"){p{a href="/admin/roles"{"Rôles et permissions"}}}
            @if p.contains("audit.view"){p{a href="/admin/audit"{"Journal d’audit"}}}
            @if p.contains("export.all"){p{a href="/admin/exports"{"Exports"}}}
            @if p.contains("skill.manage"){p{a href="/admin/competences"{"Compétences"}}}
            @if p.contains("period.manage"){p{a href="/admin/periodes"{"Périodes sensibles"}}}
            @if p.contains("coverage.rule.manage.assigned"){p{a href="/admin/continuite"{"Continuité d’activité"}}}
            @if p.contains("team.manage"){p{a href="/admin/equipes"{"Équipes"}}p{a href="/admin/sites"{"Sites et agences"}}}
            @if p.contains("account.manage"){p{a href="/admin/comptes"{"Demandes de compte"}}}
            @if p.contains("user.manage"){p{a href="/admin/textes-publics"{"Textes publics"}}p{a href="/admin/sso"{"Connexion SSO"}}p{a href="/admin/notifications"{"Livraison des notifications"}}}
            @if p.contains("user.manage")||p.contains("team.manage")||p.contains("coverage.rule.manage.assigned"){p{a href="/admin/fonctionnalites"{"Fonctionnalités"}}}
            @if p.contains("calendar.event.config"){p{a href="/admin/evenements"{"Événements et rappels du calendrier"}}}
            @if p.contains("holiday.manage"){p{a href="/admin/feries"{"Jours fériés et vacances scolaires"}}}
            @if p.contains("leaverules.manage"){p{a href="/admin/regles-conges"{"Règles de congés applicables"}}}
            @if p.contains("leaveentitlement.manage")||p.contains("leaveentitlement.decide"){p{a href="/admin/droits"{"Dossiers de droits"}}}
            @if p.contains("departureorder.manage"){p{a href="/admin/ordre-departs"{"Ordre des départs"}}}
            p{a href="/admin/documentation"{"Documentation"}}
            @if founder{p{a href="/admin/systeme"{"Maintenance de l’environnement"}}}
            @if let Ok(Some(ref health))=banner{
              p{a href="/admin/taches"{"Tâches planifiées"}}
              @for item in &health.alerts{
                section{h2{(&item.title)} p{(&item.detail)} p{(&item.action)}}
              }
            }
            @if banner.is_err()||matches!(banner,Ok(Some(ref h)) if h.unavailable){
               p role="alert"{"Le suivi des tâches est indisponible."}
            }
            @if p.contains("team.manage") || p.contains("coverage.rule.manage.assigned"){p{a href="/admin/badgeuses"{"Badgeuses"}}}
        @if p.contains("retention.manage"){p{a href="/admin/retention"{"Conservation des données"}}}
            @if p.contains("accrual.manage") || p.contains("leaveperiod.manage"){p{a href="/admin/periode-conges"{"Période CP et acquisitions"}}}
            @if p.contains("balance.adjust") && p.contains("balance.allocate"){p{a href="/admin/cloture"{"Clôture des congés"}}}
         },
        true,
    ))
}
