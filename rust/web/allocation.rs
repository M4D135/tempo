//! Corrections exceptionnelles et dotations. La prévisualisation collective
//! inclut l'éligibilité des bénéficiaires dans l'empreinte de confirmation.
pub(super) mod views;
use super::{
    accounts::{Ledger, Post, PostOptions},
    fields::Fields,
    *,
};
use crate::{ledger::Kind, rules::*};
use axum::{Form, extract::Query};
use chrono::{NaiveDate, Utc};
use maud::{Markup, html};
use sha2::{Digest, Sha256};
use sqlx::PgConnection;
pub(super) use views::page;
const PATH: &str = "/admin/soldes";
fn invalid(msg: &'static str) -> Problem {
    Problem::rule(StatusCode::UNPROCESSABLE_ENTITY, "bulk_invalid", msg)
}
fn conflict(code: &'static str, msg: &'static str) -> Problem {
    Problem::rule(StatusCode::CONFLICT, code, msg)
}
struct Allocation {
    lt: String,
    year: i32,
    qty: f64,
    reason: String,
    request: String,
    date: Option<NaiveDate>,
    team: Option<String>,
    users: Vec<String>,
    protected: bool,
    single: bool,
    preview: Option<String>,
}
impl Allocation {
    fn parse(f: &Fields) -> Result<Self> {
        let single = f.get("action") == "adjust";
        let preview = match f.get("action") {
            "adjust" | "preview" => None,
            "allocate" => Some(f.text("previewHash", 64, true)?.into()),
            _ => return Err(invalid("Opération inconnue.")),
        };
        let request = f.text("clientRequestId", 36, true)?;
        let uuid = Uuid::parse_str(request).map_err(|_| invalid("Identifiant de soumission invalide."))?;
        if uuid.hyphenated().to_string() != request.to_lowercase()
            || !(1..=8).contains(&uuid.get_version_num())
            || uuid.get_variant() != uuid::Variant::RFC4122
        {
            return Err(invalid("Identifiant de soumission invalide."));
        }
        let reason = f.text("reason", 500, true)?;
        if reason.encode_utf16().count() < 3 {
            return Err(invalid("Justifiez l’opération en au moins trois caractères."));
        }
        let qty=f.get("quantity").replace(',',".").parse::<f64>().ok().filter(|n|n.is_finite() && *n!=0. && n%0.5==0. && (single || *n>0. && *n<=366.))
           .ok_or_else(||invalid("Indiquez un nombre de jours non nul par pas de 0,5. Les dotations doivent être positives et limitées à 366 jours."))?;
        let selection = !single && f.get("teamId") == "selection";
        let team = (!selection && !f.get("teamId").is_empty()).then(|| f.get("teamId").to_string());
        let users = if single { vec![f.text("userId", 191, true)?.into()] } else { f.ids("userIds") };
        if users.len() > 500
            || (!users.is_empty() && team.is_some())
            || (selection || f.get("scope") == "selection") && users.is_empty()
            || f.get("scope") == "team" && team.is_none()
        {
            return Err(invalid("Sélectionnez une équipe ou au plus 500 personnes."));
        }
        let date = if !single && f.get("effectiveDate").is_empty() {
            None
        } else {
            let s = f.text("effectiveDate", 10, true)?;
            Some(s.parse::<NaiveDate>().ok().filter(|v| v.to_string() == s).ok_or_else(|| invalid("Date invalide."))?)
        };
        Ok(Self {
            lt: f.text("leaveTypeId", 191, true)?.into(),
            year: f.number("year", 2000, 2100)?,
            qty,
            reason: reason.into(),
            request: request.into(),
            date,
            team,
            users,
            protected: f.enabled("allowProtectedPeriod"),
            single,
            preview,
        })
    }
}
async fn opened(tx: &mut PgConnection, org: &str, year: i32) -> Result<()> {
    let status = sqlx::query_scalar::<_, String>(
        r#"SELECT status::text FROM "CloseoutRun" WHERE "organizationId"=$1 AND year=$2"#,
    )
    .bind(org)
    .bind(year)
    .fetch_optional(tx)
    .await?;
    match status.as_deref() {
        Some("PENDING") => Err(conflict("period_closing", "La clôture de cet exercice est en cours.")),
        Some("COMPLETED") => Err(conflict("period_closed", "Cet exercice est clos. Choisissez un exercice ouvert.")),
        _ => Ok(()),
    }
}
async fn adjust(tx: &mut PgConnection, u: &User, a: &Allocation) -> Result<Markup> {
    let uid = &a.users[0];
    let date = a.date.ok_or_else(|| invalid("Indiquez la date d’effet."))?;
    let (config, _) = calculation::org_period(tx, &u.org).await?;
    if config.year(date) != a.year {
        return Err(invalid("La date d’effet doit appartenir à l’exercice choisi."));
    }
    let (label,active)=sqlx::query_as::<_,(String,bool)>(r#"SELECT t.label,a.status='ACTIVE' AND a."deletedAt" IS NULL FROM "User" a JOIN "LeaveType" t ON t."organizationId"=a."organizationId"
        WHERE a.id=$1 AND t.id=$2 AND a."organizationId"=$3"#).bind(uid).bind(&a.lt).bind(&u.org).fetch_optional(&mut *tx).await?.ok_or_else(||invalid("Compte ou type introuvable."))?;
    let key = format!("admin-adjustment:{}:{}:{}", u.org, u.id, a.request);
    let existing=sqlx::query_scalar::<_,bool>(r#"SELECT a."userId"=$2 AND a."leaveTypeId"=$3 AND x.quantity::float8=$4 AND x."effectiveDate"=$5 AND x.reason IS NOT DISTINCT FROM $6
        FROM "LeaveBalanceTransaction" x JOIN "LeaveBalanceAccount" a ON a.id=x."accountId"
        JOIN "User" p ON p.id=a."userId" AND p."organizationId"=$7 JOIN "LeaveType" t ON t.id=a."leaveTypeId" AND t."organizationId"=$7 WHERE x."sourceKey"=$1"#)
        .bind(&key).bind(uid).bind(&a.lt).bind(a.qty).bind(date.to_string()).bind(&a.reason).bind(&u.org).fetch_optional(&mut *tx).await?;
    match existing {
        Some(true) => return Ok(html! {p{"Cette correction est déjà enregistrée."}}),
        Some(false) => {
            return Err(conflict(
                "idempotency_conflict",
                "Cette soumission a déjà été utilisée avec un autre ajustement.",
            ));
        }
        None => {}
    }
    opened(tx, &u.org, a.year).await?;
    let mut ledger = Ledger::new(u.org.clone());
    let account = ledger.ensure_account(tx, uid, &a.lt, a.year).await?;
    let state = ledger.load_account_state(tx, &account).await?;
    if state.closed {
        return Err(conflict("period_closed", "Ce compte est clos. Choisissez un exercice ouvert."));
    }
    let protected = state.frozen || !active;
    if protected && !a.protected {
        return Err(conflict(
            "protected_balance",
            "Solde gelé ou compte désactivé. Confirmez la correction exceptionnelle.",
        ));
    }
    let created = ledger
        .post_transaction(
            tx,
            Post {
                account_id: &account,
                request_id: None,
                adjustment_request_id: None,
                source_key: Some(&key),
                kind: Kind::Adjustment,
                quantity: a.qty,
                effective_date: &date.to_string(),
                reason: Some(&a.reason),
                created_by_id: Some(&u.id),
            },
            PostOptions { allow_frozen: protected, ..Default::default() },
        )
        .await?;
    ledger.settle_closed_accounts(tx).await?;
    notify::audit(tx,&u.org,Some(&u.id),"balance.adjust","user",uid,json!({"leaveTypeId":a.lt,"quantity":a.qty,"effectiveDate":date,"protectedPeriodOverride":protected,"ledgerTransactionId":created})).await?;
    notify::notify(
        tx,
        &u.org,
        notify::Notice {
            user_id: uid,
            kind: "balance_adjusted",
            title: "Votre solde a été ajusté",
            body: Some(&format!("{} jour(s) sur {label}.", format!("{:+}", a.qty).replace('.', ","))),
            url: Some("/mes-conges"),
            key: Some(&format!("balance-adjusted:{created}")),
            ..Default::default()
        },
    )
    .await?;
    Ok(html! {p{"Correction enregistrée sur "(label)" · "(a.qty)" j."}})
}
struct Target {
    id: String,
    name: String,
    eligible: bool,
}
struct Distribution {
    label: String,
    targets: Vec<Target>,
    hash: String,
    date: String,
}
async fn resolve(tx: &mut PgConnection, u: &User, a: &Allocation) -> Result<Distribution> {
    let label = sqlx::query_scalar::<_, String>(
        r#"SELECT label FROM "LeaveType" WHERE "organizationId"=$1 AND id=$2 AND active
       AND ($3::text IS NULL OR EXISTS(SELECT FROM "Team" WHERE id=$3 AND "organizationId"=$1 AND active))"#,
    )
    .bind(&u.org)
    .bind(&a.lt)
    .bind(&a.team)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(|| invalid("Équipe ou type introuvable."))?;
    let (period, tz) = calculation::org_period(tx, &u.org).await?;
    let (period_start, period_end) = period.bounds(a.year).map_err(planstore::domain)?;
    let today = Utc::now().with_timezone(&tz.parse::<chrono_tz::Tz>().map_err(|_| Problem::internal())?).date_naive();
    let dated = clamp_effective_date(today, a.date, &PeriodBounds { period_start, period_end });
    let effective = dated
        .effective_date
        .ok_or_else(|| Problem::rule(StatusCode::UNPROCESSABLE_ENTITY, "bulk_date", dated.error.unwrap_or_default()))?;
    opened(tx, &u.org, a.year).await?;
    let rows=sqlx::query_as::<_,(String,String,String,Option<String>,bool)>(r#"SELECT p.id,p."firstName",p."lastName",p."displayName",NOT coalesce(a.frozen OR a.locked,false)
       FROM "User" p LEFT JOIN "LeaveBalanceAccount" a ON a."userId"=p.id AND a."leaveTypeId"=$2 AND a."periodStart"=$3
       WHERE p."organizationId"=$1 AND p.status='ACTIVE' AND p."deletedAt" IS NULL AND (cardinality($4::text[])=0 OR p.id=ANY($4))
       AND ($5::text IS NULL OR p."primaryTeamId"=$5 OR EXISTS(SELECT FROM "TeamMembership" m WHERE m."userId"=p.id AND m."teamId"=$5
         AND (m."startDate" IS NULL OR m."startDate"::date<=$6) AND (m."endDate" IS NULL OR m."endDate"::date>=$6)))
       ORDER BY p.id"#).bind(&u.org).bind(&a.lt).bind(period_start.to_string()).bind(&a.users).bind(&a.team).bind(PgCivil(effective)).fetch_all(tx).await?;
    if rows.is_empty() || !a.users.is_empty() && rows.len() != a.users.len() {
        return Err(invalid("Sélection vide, inactive ou extérieure à votre organisation."));
    }
    let targets = rows
        .into_iter()
        .map(|(id, first, last, name, eligible)| Target {
            id,
            name: name.unwrap_or_else(|| crate::people::person_display_name(&first, Some(&last))),
            eligible,
        })
        .collect::<Vec<_>>();
    let payload = BulkAllocationPayload {
        organization_id: u.org.clone(),
        actor_id: u.id.clone(),
        leave_type_id: a.lt.clone(),
        year: i64::from(a.year),
        quantity: a.qty,
        reason: a.reason.clone(),
        effective_date: effective.to_string(),
        beneficiary_ids: targets.iter().map(|t| t.id.clone()).collect(),
        eligibility: Some(
            targets.iter().map(|t| EligibilityEntry { id: t.id.clone(), will_credit: t.eligible }).collect(),
        ),
    };
    let hash = format!("{:x}", Sha256::digest(canonical_bulk_allocation_payload(&payload)));
    Ok(Distribution { label, targets, hash, date: payload.effective_date })
}
async fn bulk(tx: &mut PgConnection, u: &User, a: &Allocation) -> Result<Markup> {
    let prefix = bulk_allocation_source_key_prefix(&BulkAllocationSourceKeyInput {
        organization_id: u.org.clone(),
        actor_id: u.id.clone(),
        client_request_id: a.request.clone(),
    });
    let Some(previous) = &a.preview else { return Ok(views::preview(a, &resolve(tx, u, a).await?)) };
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))").bind(&prefix).execute(&mut *tx).await?;
    let d = resolve(tx, u, a).await?;
    if previous != &d.hash {
        return Err(conflict(
            "preview_stale",
            "L’aperçu ne correspond plus aux bénéficiaires ou aux comptes. Vérifiez un nouvel aperçu.",
        ));
    }
    let prior=sqlx::query_scalar::<_,String>(r#"SELECT x."sourceKey" FROM "LeaveBalanceTransaction" x JOIN "LeaveBalanceAccount" a ON a.id=x."accountId"
        JOIN "User" p ON p.id=a."userId" AND p."organizationId"=$1 JOIN "LeaveType" t ON t.id=a."leaveTypeId" AND t."organizationId"=$1
        WHERE starts_with(x."sourceKey",$2)"#).bind(&u.org).bind(&prefix).fetch_all(&mut *tx).await?.into_iter().collect::<std::collections::HashSet<_>>();
    if prior.iter().any(|key| !bulk_allocation_source_key_matches_prefix(key, &prefix, &d.hash)) {
        return Err(conflict("payload_changed", "Cette soumission a déjà été utilisée avec une autre saisie."));
    }
    let mut ledger = Ledger::new(u.org.clone());
    let (mut allocated, mut replayed) = (0, 0);
    let mut skipped = vec![];
    for t in &d.targets {
        if !t.eligible {
            skipped.push(t.name.as_str());
            continue;
        }
        let source = bulk_allocation_source_key(&prefix, &d.hash, &t.id);
        if prior.contains(&source) {
            replayed += 1;
            continue;
        }
        let account = ledger.ensure_account(tx, &t.id, &a.lt, a.year).await?;
        let state = ledger.load_account_state(tx, &account).await?;
        if state.frozen || state.closed {
            return Err(conflict("preview_stale", "Un compte est maintenant protégé. Recommencez l’aperçu."));
        }
        ledger
            .post_transaction(
                tx,
                Post {
                    account_id: &account,
                    request_id: None,
                    adjustment_request_id: None,
                    source_key: Some(&source),
                    kind: Kind::Allocation,
                    quantity: a.qty,
                    effective_date: &d.date,
                    reason: Some(&a.reason),
                    created_by_id: Some(&u.id),
                },
                PostOptions::default(),
            )
            .await?;
        allocated += 1;
    }
    ledger.settle_closed_accounts(tx).await?;
    if allocated > 0 {
        notify::audit(tx,&u.org,Some(&u.id),"balance.allocate_bulk","leave_type",&a.lt,json!({"year":a.year,"quantity":a.qty,"effectiveDate":d.date,
            "allocated":allocated,"replayed":replayed,"frozenSkipped":skipped.len(),"teamId":a.team,"clientRequestId":a.request,"payloadHash":d.hash})).await?;
    }
    Ok(html! {p{(allocated)" dotation(s) enregistrée(s) · "(replayed)" déjà enregistrée(s)."}
    @if !skipped.is_empty(){p{"Comptes gelés ou verrouillés ignorés — "(skipped.join(", "))}}})
}
pub(super) async fn save(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Form(f): Form<Fields>,
) -> Result<Response> {
    let u = User::require(u)?;
    let args = (u, f);
    let run = || {
        store::serializable(&app.config.pool, &args, |tx, (u, f)| {
            Box::pin(async move {
                let p = acl::effective(tx, u).await?;
                if !p.contains(if f.get("action") == "adjust" { "balance.adjust" } else { "balance.allocate" }) {
                    return Err(Problem::denied("Permission de gestion des soldes requise."));
                }
                let a = Allocation::parse(f)?;
                if a.single { adjust(tx, u, &a).await } else { bulk(tx, u, &a).await }
            })
        })
    };
    // Une collision de clé entre deux instantanés peut survenir après le verrou.
    // La nouvelle transaction relit et compare alors l'écriture déjà commise.
    let content = match run().await {
        Err(Problem(_, _, _, Some("unique_conflict"))) => run().await?,
        result => result?,
    };
    Ok(pages::layout(
        "Gestion des soldes",
        html! {h1{"Gestion des soldes"}(content)a href=(PATH){"Retour aux soldes"}},
        true,
    ))
}
