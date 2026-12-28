//! Boîte des décisions. Seule la première étape ouverte de la version courante est actionnable.
use super::*;
use crate::decisions::{
    DecisionKind, DecisionTiming, DecisionTimingLike, decision_kind_label, filter_decisions, prioritize_decisions,
};
use axum::extract::Query;
use chrono::{NaiveDateTime, Utc};
use maud::html;
use serde::Deserialize;
use sqlx::Row;

#[derive(Clone)]
struct Item {
    timing: DecisionTiming,
    href: String,
    name: String,
    portrait: maud::Markup,
    label: String,
    quantity: f64,
    delegated: bool,
}
impl DecisionTimingLike for Item {
    fn as_timing(&self) -> &DecisionTiming {
        &self.timing
    }
}

#[derive(Deserialize, Default)]
pub(super) struct Filters {
    kind: Option<DecisionKind>,
    urgent: Option<bool>,
}

pub(super) async fn list(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Query(filters): Query<Filters>,
) -> Result<Response> {
    let u = match pages::signed(u) {
        Ok(u) => u,
        Err(r) => return Ok(r.into_response()),
    };
    let panel = inbox(&app.config, &u, filters).await?.panel;
    Ok(pages::layout("Pré-validations", html! {h1{"Pré-validations"} (panel)}, true))
}
pub(super) struct Inbox {
    pub total: usize,
    pub adjustments: usize,
    pub panel: maud::Markup,
}
pub(super) async fn inbox(c: &Config, u: &User, filters: Filters) -> Result<Inbox> {
    let rows = actionable(c, u, false).await?;
    let mut items = Vec::new();
    for row in rows {
        let id: &str = row.try_get("request_id")?;
        let kind = match row.try_get("decision_kind")? {
            "BALANCE" => DecisionKind::Balance,
            "SHORTEN_PENDING" => DecisionKind::Shortening,
            "CANCELLATION_PENDING" => DecisionKind::Cancellation,
            _ => DecisionKind::Leave,
        };
        let (prefix, href) = if kind == DecisionKind::Balance {
            ("balance", format!("/validations/ajustements/{id}"))
        } else {
            ("request", format!("/validations/{id}"))
        };
        items.push(Item {
            href,
            timing: DecisionTiming {
                id: format!("{prefix}:{id}"),
                kind,
                date: row.try_get("start")?,
                end_date: row.try_get("finish")?,
                requested_at: row.civil::<NaiveDateTime>("requested")?.and_utc().to_rfc3339(),
            },
            name: row.try_get("name")?,
            portrait: profile::menu_portrait(&row)?,
            label: row.try_get("label")?,
            quantity: row.try_get("qty")?,
            delegated: row.try_get("delegated")?,
        });
    }
    let ordered = prioritize_decisions(&items, &Utc::now().with_timezone(&u.zone).date_naive().to_string());
    let kinds = [
        (DecisionKind::Leave, "leave"),
        (DecisionKind::Cancellation, "cancellation"),
        (DecisionKind::Shortening, "shortening"),
        (DecisionKind::Balance, "balance"),
    ];
    let urgent = ordered.iter().filter(|x| x.urgency.urgent).count();
    let filtered = filter_decisions(&ordered, filters.kind, filters.urgent.unwrap_or(false));
    Ok(Inbox {
        total: ordered.len(),
        adjustments: ordered.iter().filter(|x| x.item.timing.kind == DecisionKind::Balance).count(),
        panel: html! {
           @if ordered.is_empty(){p{"Rien à traiter. Tout est à jour."}}
           @else{
            p{(ordered.len())(if ordered.len()==1{" décision en attente"}else{" décisions en attente"})" · "(urgent)" à traiter rapidement."}
            div.info-panel.decision-info role="status"{(icons::icon("Info"))"Tempo prépare le planning d’équipe. La décision définitive reste enregistrée dans l’outil officiel RH."}
            @if filters.kind.is_none() && !filters.urgent.unwrap_or(false) {
                div id="decision-filter" hidden{
                    div.filter-row{
                        label{"Type de décision" select name="decision"{
                            option value="all"{"Toutes les décisions (" (ordered.len()) ")"}
                            @for (kind,key) in kinds{
                                @let n=ordered.iter().filter(|x|x.item.timing.kind==kind).count();
                                option value=(key){(decision_kind_label(kind))" (" (n) ")"}
                            }
                        }}
                        label{input type="checkbox" name="urgent";"À traiter rapidement ("(urgent)")"}
                    }
                    p role="status"{}
                    p.meta{"En cours, dans les 7 jours, à régulariser, puis plus tard. À date égale, les demandes les plus anciennes passent d’abord."}
                    section.empty-decisions hidden{
                        h2{"Aucune décision pour ces filtres"}
                        p{"Les autres demandes restent disponibles dans la file."}
                        button.secondary type="button"{"Afficher toutes les décisions"}
                    }
                }
            }
            nav id="decision-links" aria-label="Filtrer les décisions"{
              a href="/validations"{"Tout (" (ordered.len()) ")"}
              a href="/validations?urgent=true"{"Urgent (" (urgent) ")"}
              @for (kind,key) in kinds{
               @let n=ordered.iter().filter(|x|x.item.timing.kind==kind).count();
               @if n>0 {a href={"/validations?kind="(key)}{(decision_kind_label(kind))" (" (n) ")"}}
              }
            }
            section id="decision-list" aria-label="File de décisions"{
             @for row in filtered{
                @let x=row.item;
                @let key=kinds.iter().find(|(k,_)|*k==x.timing.kind).map(|p|p.1).unwrap_or_default();
                article data-kind=(key) data-urgent[row.urgency.urgent]{
                  a href=(x.href){
                    (x.portrait)
                    div{
                        h3{(x.name)}
                        @let icon=match x.timing.kind {
                            DecisionKind::Balance=>"Scale",
                            DecisionKind::Leave=>"CheckSquare",
                            DecisionKind::Cancellation=>"Undo2",
                            DecisionKind::Shortening=>"Scissors",
                        };
                        div.decision-labels{
                            span{(icons::icon(icon))(decision_kind_label(x.timing.kind))}
                            @if let Some(label)=row.urgency.label{
                                b data-urgency=(match row.urgency.priority {
                                    crate::decisions::DecisionPriority::Current=>"current",
                                    crate::decisions::DecisionPriority::Soon=>"soon",
                                    _=>"regularize",
                                }){(icons::icon("Clock3"))(label)}
                            }
                        }
                        p{
                            @if x.timing.kind==DecisionKind::Balance{
                                "Effet au "(x.timing.date.parse().map(home::short_date).unwrap_or_else(|_|pages::date_fr(&x.timing.date)))
                            }@else{
                                (actions::range(&x.timing.date,x.timing.end_date.as_deref().unwrap_or(&x.timing.date))?)
                            }
                            " · "(x.label)" · "
                            @if x.timing.kind==DecisionKind::Balance{
                                @if x.quantity>0.0{"+"}
                                (x.quantity.to_string().replace('.',","))" j"
                            }@else{
                                (crate::recording::format_days_fr(x.quantity))
                            }
                            @if x.delegated {" · Par délégation"}
                        }
                    }
                    (icons::icon("ArrowRight"))
                  }
                }
             }
            }
           }

        },
    })
}

async fn actionable(config: &Config, u: &User, only_requests: bool) -> Result<Vec<sqlx::postgres::PgRow>> {
    let mut tx = config.pool.begin().await?;
    let p = acl::effective(&mut tx, u).await?;
    let any = p.contains("request.approve.any");
    let team = p.contains("request.approve.team");
    if only_requests && !(any || team) {
        return Err(Problem::denied("Accès refusé — permission insuffisante."));
    }
    let rows=sqlx::query(r#"SELECT r.id AS request_id,coalesce(o."displayName",o."firstName"||' '||o."lastName") AS name,l.label,
         r.status::text AS decision_kind,r."startDate" AS start,r."endDate" AS finish,r."chargedQuantity"::float8 AS qty,
         a."delegatedFromUserId" IS NOT NULL AS delegated,
         coalesce((SELECT max(e."createdAt") FROM "LeaveRequestEvent" e WHERE e."requestId"=r.id
         AND e.type IN ('submitted','cancellation_requested','shorten_requested')),r."submittedAt",r."createdAt") AS requested,
        jsonb_build_object('requestId',r.id,'version',r.version,'status',r.status,
          'requester',jsonb_build_object('id',o.id,'firstName',o."firstName",'lastName',o."lastName",'displayName',o."displayName",'emoji',o."avatarEmoji",'color',o."avatarColor"),
          'leaveType',jsonb_build_object('code',l.code,'label',l.label),'startDate',r."startDate",'endDate',r."endDate",
          'chargedQuantity',r."chargedQuantity"::float8,'delegated',a."delegatedFromUserId" IS NOT NULL) AS api,
         o.id,o."avatarColor" AS color,o."avatarEmoji" AS value,
         CASE WHEN o."avatarImage" IS NULL THEN 'EMOJI' ELSE 'IMAGE' END AS kind,
         o."avatarZoom",o."avatarOffsetX",o."avatarOffsetY"
         FROM "LeaveRequest" r JOIN "User" o ON o.id=r."userId" AND o."organizationId"=$1
         JOIN "LeaveType" l ON l.id=r."leaveTypeId" AND l."organizationId"=$1
         JOIN LATERAL (SELECT s."approverUserId",s."delegatedFromUserId" FROM "ApprovalStep" s
              WHERE s."leaveRequestId"=r.id AND s.status='PENDING' AND s."requestVersion"=r.version ORDER BY s.sequence LIMIT 1) a ON TRUE
         JOIN "User" ap ON ap.id=a."approverUserId" AND ap."organizationId"=$1
         WHERE r."organizationId"=$1 AND r."userId"<>$2 AND r.status IN ('PENDING','CANCELLATION_PENDING','SHORTEN_PENDING')
         AND ($3 OR ($4 AND (a."approverUserId"=$2 OR a."delegatedFromUserId"=$2)))
         UNION ALL
         SELECT b.id,coalesce(o."displayName",o."firstName"||' '||o."lastName"),l.label,'BALANCE',b."effectiveDate",NULL::text,
         b.quantity::float8,b."delegatedFromUserId" IS NOT NULL,b."createdAt",NULL::jsonb,
         o.id,o."avatarColor",o."avatarEmoji",CASE WHEN o."avatarImage" IS NULL THEN 'EMOJI' ELSE 'IMAGE' END,
         o."avatarZoom",o."avatarOffsetX",o."avatarOffsetY"
         FROM "BalanceAdjustmentRequest" b JOIN "User" o ON o.id=b."requesterId" AND o."organizationId"=$1
         JOIN "LeaveType" l ON l.id=b."leaveTypeId" AND l."organizationId"=$1
         WHERE $5 AND b."organizationId"=$1 AND b."approverUserId"=$2 AND b."requesterId"<>$2 AND b.status='PENDING' ORDER BY start"#)
        .bind(&u.org).bind(&u.id).bind(any).bind(team).bind(!only_requests&&p.contains("balance.adjustment.approve.team")).fetch_all(&mut *tx).await?;
    tx.commit().await?;
    Ok(rows)
}
pub(super) async fn api(State(app): State<App>, Extension(u): Extension<Option<User>>) -> Result<Json<Value>> {
    let rows = actionable(&app.config, &User::require(u)?, true).await?;
    let items = rows.iter().map(|row| row.try_get::<Value, _>("api")).collect::<std::result::Result<Vec<_>, _>>()?;
    Ok(Json(json!({"items":items})))
}
