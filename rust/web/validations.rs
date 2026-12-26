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
    label: String,
    quantity: f64,
    delegated: bool,
}
impl DecisionTimingLike for Item {
    fn as_timing(&self) -> &DecisionTiming {
        &self.timing
    }
}

#[derive(Deserialize)]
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
    let mut tx = app.config.pool.begin().await?;
    let p = acl::effective(&mut tx, &u).await?;
    let any = p.contains("request.approve.any");
    let rows=sqlx::query(r#"SELECT r.id,coalesce(o."displayName",o."firstName"||' '||o."lastName") AS name,l.label,
         r.status::text AS kind,r."startDate" AS start,r."endDate" AS finish,r."chargedQuantity"::float8 AS qty,
         a."delegatedFromUserId" IS NOT NULL AS delegated,
         coalesce((SELECT max(e."createdAt") FROM "LeaveRequestEvent" e WHERE e."requestId"=r.id
         AND e.type IN ('submitted','cancellation_requested','shorten_requested')),r."submittedAt",r."createdAt") AS requested
         FROM "LeaveRequest" r JOIN "User" o ON o.id=r."userId" AND o."organizationId"=$1
         JOIN "LeaveType" l ON l.id=r."leaveTypeId" AND l."organizationId"=$1
         JOIN LATERAL (SELECT s."approverUserId",s."delegatedFromUserId" FROM "ApprovalStep" s
              WHERE s."leaveRequestId"=r.id AND s.status='PENDING' AND s."requestVersion"=r.version ORDER BY s.sequence LIMIT 1) a ON TRUE
         JOIN "User" ap ON ap.id=a."approverUserId" AND ap."organizationId"=$1
         WHERE r."organizationId"=$1 AND r."userId"<>$2 AND r.status IN ('PENDING','CANCELLATION_PENDING','SHORTEN_PENDING')
         AND ($3 OR ($4 AND (a."approverUserId"=$2 OR a."delegatedFromUserId"=$2)))
         UNION ALL
         SELECT b.id,coalesce(o."displayName",o."firstName"||' '||o."lastName"),l.label,'BALANCE',b."effectiveDate",NULL::text,
         b.quantity::float8,b."delegatedFromUserId" IS NOT NULL,b."createdAt"
         FROM "BalanceAdjustmentRequest" b JOIN "User" o ON o.id=b."requesterId" AND o."organizationId"=$1
         JOIN "LeaveType" l ON l.id=b."leaveTypeId" AND l."organizationId"=$1
         WHERE $5 AND b."organizationId"=$1 AND b."approverUserId"=$2 AND b."requesterId"<>$2 AND b.status='PENDING'"#)
        .bind(&u.org).bind(&u.id).bind(any).bind(p.contains("request.approve.team")).bind(p.contains("balance.adjustment.approve.team")).fetch_all(&mut *tx).await?;
    tx.commit().await?;
    let mut items = Vec::new();
    for row in rows {
        let id: &str = row.try_get("id")?;
        let kind = match row.try_get("kind")? {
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
                requested_at: row.try_get::<NaiveDateTime, _>("requested")?.and_utc().to_rfc3339(),
            },
            name: row.try_get("name")?,
            label: row.try_get("label")?,
            quantity: row.try_get("qty")?,
            delegated: row.try_get("delegated")?,
        });
    }
    let ordered = prioritize_decisions(&items, &Utc::now().with_timezone(&u.zone).date_naive().to_string());
    let urgent = ordered.iter().filter(|x| x.urgency.urgent).count();
    let filtered = filter_decisions(&ordered, filters.kind, filters.urgent.unwrap_or(false));
    Ok(pages::layout(
        "Pré-validations",
        html! {
           h1{"Pré-validations"}
           @if ordered.is_empty(){p{"Rien à traiter. Tout est à jour."}}
           @else{
            nav aria-label="Filtrer les décisions"{
              a href="/validations"{"Tout (" (ordered.len()) ")"}
              a href="/validations?urgent=true"{"Urgent (" (urgent) ")"}
              @for (kind,key) in [(DecisionKind::Leave,"leave"),(DecisionKind::Cancellation,"cancellation"),(DecisionKind::Shortening,"shortening"),(DecisionKind::Balance,"balance")]{
               @let n=ordered.iter().filter(|x|x.item.timing.kind==kind).count();
               @if n>0 {a href={"/validations?kind="(key)}{(decision_kind_label(kind))" (" (n) ")"}}
              }
            }
            section{
             @for row in filtered{
                @let x=row.item;
                article{
                  div{
                     h3{a href=(x.href){(x.name)" · "(x.label)}}
                     (decision_kind_label(x.timing.kind))" · "(pages::date_fr(&x.timing.date))
                     @if let Some(date)=x.timing.end_date{" – "(pages::date_fr(&date))}
                     " · "(x.quantity.to_string().replace('.',","))" j"
                     @if x.delegated {" · Par délégation"}
                  }
                  @if let Some(label)=row.urgency.label{b{(label)}}
                }
             }
            }
           }
           p.meta{"Tempo prépare le planning d’équipe. La décision définitive reste enregistrée dans l’outil officiel RH."}
        },
        true,
    ))
}
