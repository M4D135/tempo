use super::*;
use axum::extract::Query;
use chrono::NaiveDateTime;
use maud::html;
use serde::Deserialize;
use sqlx::Row;

#[derive(Default, Deserialize)]
#[serde(default)]
pub(super) struct Filter {
    famille: String,
    page: String,
}
const FAMILIES: &[(&str, &str, &[&str])] = &[
    ("toutes", "Toutes", &[]),
    ("demandes", "Demandes", &["leave_request."]),
    ("soldes", "Soldes", &["balance."]),
    ("utilisateurs", "Utilisateurs", &["user."]),
    ("comptes", "Comptes", &["account_request."]),
    ("config", "Configuration", &["team.", "skill.", "sensitive_period.", "leave_type.", "holidays."]),
    ("auth", "Connexions", &["auth."]),
];
pub(super) async fn audit(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Query(q): Query<Filter>,
) -> Result<Response> {
    let u = match pages::signed(u) {
        Ok(u) => u,
        Err(r) => return Ok(r.into_response()),
    };
    let mut tx = app.config.pool.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY").execute(&mut *tx).await?;
    if !acl::effective(&mut tx, &u).await?.contains("audit.view") {
        return Err(Problem::denied("La consultation du journal nécessite une autorisation."));
    }
    let (key, _, prefixes) = FAMILIES.iter().find(|f| f.0 == q.famille).copied().unwrap_or(FAMILIES[0]);
    let page = q.page.parse::<i64>().unwrap_or(1).clamp(1, i64::MAX / 50);
    let total: i64 = sqlx::query_scalar(
        r#"SELECT count(*) FROM "AuditEvent" e WHERE e."organizationId"=$1 AND
       (cardinality($2::text[])=0 OR EXISTS(SELECT FROM unnest($2::text[]) p WHERE starts_with(e.action,p)))"#,
    )
    .bind(&u.org)
    .bind(prefixes)
    .fetch_one(&mut *tx)
    .await?;
    let rows=sqlx::query(r#"SELECT e."createdAt",e.action,e."subjectType",e.data,CASE WHEN e."actorId" IS NULL THEN 'Système'
       WHEN u.id IS NULL THEN '—' ELSE coalesce(u."displayName",concat_ws(' ',u."firstName",u."lastName")) END AS actor
       FROM "AuditEvent" e LEFT JOIN "User" u ON u.id=e."actorId" AND u."organizationId"=e."organizationId"
       WHERE e."organizationId"=$1 AND (cardinality($2::text[])=0 OR EXISTS(SELECT FROM unnest($2::text[]) p WHERE starts_with(e.action,p)))
       ORDER BY e."createdAt" DESC,e.id LIMIT 50 OFFSET $3"#).bind(&u.org).bind(prefixes).bind((page-1)*50).fetch_all(&mut *tx).await?;
    tx.commit().await?;
    let count = ((total + 49) / 50).max(1);
    let link = |n| format!("/admin/audit?famille={key}&page={n}");
    Ok(pages::layout(
        "Journal d’audit",
        html! {
            (crate::web::pages::back_to_admin())h1{"Journal d’audit"}
            p{(total)" événements · heure de Paris"}
            nav aria-label="Filtrer par famille"{@for (family,title,_) in FAMILIES{
                a href=(format!("/admin/audit?famille={family}")) aria-current=[(*family==key).then_some("page")]{(title)}
            }}
            @if rows.is_empty(){p{"Aucun événement dans cette famille."}}
            @else{div.scroll{table{
                thead{tr{th{"Date et heure"}th{"Auteur"}th{"Action"}th{"Objet"}th{"Détails"}}}
                tbody{@for row in rows{
                    @let data=row.try_get::<Value,_>("data")?;
                    tr{
                        td{(row.civil::<NaiveDateTime>("createdAt")?.and_utc().with_timezone(&chrono_tz::Europe::Paris).format("%d/%m/%y %H:%M:%S"))}
                        td{(row.try_get::<&str,_>("actor")?)}td{code{(row.try_get::<&str,_>("action")?)}}
                        td{(row.try_get::<&str,_>("subjectType")?)}
                        td{@if data==json!({}){"—"}@else{details{summary{"Afficher"}pre.multiline{(data)}}}}
                    }
                }}
            }}}
            @if count>1||page>1{nav aria-label="Pagination"{
                @if page>1{a href=(link(page-1)){"Précédent"}}" Page "(page)" sur "(count)" "
                @if page<count{a href=(link(page+1)){"Suivant"}}
            }}
        },
        true,
    ))
}
#[derive(Default, Deserialize)]
#[serde(default)]
pub(super) struct Period {
    du: String,
    au: String,
}
pub(super) async fn exports(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Query(q): Query<Period>,
) -> Result<Response> {
    let u = match pages::signed(u) {
        Ok(u) => u,
        Err(r) => return Ok(r.into_response()),
    };
    let mut tx = app.config.pool.begin().await?;
    let perms = acl::effective(&mut tx, &u).await?;
    if !perms.contains("export.all") {
        return Err(Problem::denied("Accès aux exports de l’organisation refusé."));
    }
    let enabled = store::personal_features(&mut tx, &u, false).await?.enabled.get("exports") == Some(&true);
    tx.commit().await?;
    let mut params = url::form_urlencoded::Serializer::new(String::new());
    for (name, value) in [("du", &q.du), ("au", &q.au)] {
        if !value.is_empty() {
            planstore::civil(value)?;
            params.append_pair(name, value);
        }
    }
    let period = params.finish();
    if crate::interchange::parse_export_period(&period, false).is_none() {
        return Err(Problem::rule(
            StatusCode::UNPROCESSABLE_ENTITY,
            "export_query_invalid",
            "Vérifiez les dates de la période.",
        ));
    }
    let requests = if period.is_empty() { "scope=org".to_owned() } else { format!("{period}&scope=org") };
    Ok(pages::layout(
        "Exports",
        html! {
            (crate::web::pages::back_to_admin())h1{"Exports"}
            p{"Chaque téléchargement est journalisé. Les cellules CSV pouvant être interprétées comme des formules sont neutralisées."}
            @if !enabled{p{"Les exports métier sont désactivés."}}
            form method="get" action="/admin/exports"{
                fieldset{legend{"Période des demandes et du journal"}
                    label{"Du" input type="date" name="du" value=(q.du);}
                    label{"Au" input type="date" name="au" value=(q.au);}
                    button{"Appliquer la période"}" " a href="/admin/exports"{"Toutes les dates"}
                }
                p{"Le filtre porte sur la date de début des demandes et les jours UTC du journal."}
            }
            @if perms.contains("calendar.view.team")||perms.contains("calendar.view.all"){p{a href="/admin/rapprochement-excel"{"Vérifier un ancien planning Excel"}}}
            @if enabled{
                section{h2{"Demandes de l’organisation"}
                    p{"Les motifs privés et les commentaires sont exclus des fichiers."}
                    p{a download href=(format!("/api/v1/exports/demandes?{requests}")){"Toutes les demandes (CSV)"}}
                    p{a download href=(format!("/api/v1/exports/demandes?{requests}&format=interop-v1")){"Données détaillées avec identifiants, codes et demi-journées (CSV)"}}
                }
                section{h2{"Droits et absences"}
                    p{a download href="/api/v1/exports/soldes"{"Soldes de l’année (CSV)"}}
                    p{a download href="/api/v1/exports/provision"{"Provision comptable (CSV)"}}
                    p{a download href="/api/v1/exports/calendrier"{"Calendrier des absences approuvées (ICS)"}}
                }
            }
            @if perms.contains("audit.view"){
                section{h2{"Journal d’audit"}p{"Au-delà de 10 000 événements, réduisez la période."}
                    p{a download href=(format!("/api/v1/exports/audit?{period}")){"Journal d’audit (CSV)"}}
                }
            }
        },
        true,
    ))
}
