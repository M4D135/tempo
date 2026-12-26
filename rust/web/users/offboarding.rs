use super::*;
use crate::state::{Action, Status};
use chrono::Utc;
use sha2::{Digest, Sha256};

pub(super) fn today(u: &User) -> String {
    Utc::now().with_timezone(&u.zone).date_naive().to_string()
}
#[derive(serde::Serialize)]
struct Request {
    id: String,
    start: String,
    end: String,
    status: Status,
    version: i32,
}
#[derive(serde::Serialize)]
struct Preview {
    requests: Vec<Request>,
    approvals: i64,
    adjustments: i64,
    delegations: i64,
    balances: i64,
    manager: Option<String>,
}
impl Preview {
    async fn load(tx: &mut PgConnection, u: &User, target: &Account, from: &str) -> Result<Self> {
        let rows=sqlx::query_as::<_,(String,String,String,String,i32)>(r#"SELECT id,"startDate","endDate",status::text,version FROM "LeaveRequest"
         WHERE "organizationId"=$1 AND "userId"=$2 AND status IN ('DRAFT','PENDING','CHANGES_REQUESTED','APPROVED','CANCELLATION_PENDING','SHORTEN_PENDING')
         AND "endDate">=$3 ORDER BY "startDate",id"#)
         .bind(&u.org).bind(&target.id).bind(from).fetch_all(&mut *tx).await?;
        let mut requests = vec![];
        for (id, start, end, status, version) in rows {
            let status = serde_json::from_value(json!(status)).map_err(|_| Problem::internal())?;
            requests.push(Request { id, start, end, status, version });
        }
        let (approvals,adjustments,delegations,balances,manager)=sqlx::query_as::<_,(i64,i64,i64,i64,Option<String>)>(r#"SELECT
         (SELECT count(*) FROM "ApprovalStep" a JOIN "LeaveRequest" r ON r.id=a."leaveRequestId" AND r."organizationId"=$1 WHERE a.status='PENDING' AND a."approverUserId"=$2),
         (SELECT count(*) FROM "BalanceAdjustmentRequest" WHERE "organizationId"=$1 AND status='PENDING' AND "approverUserId"=$2),
         (SELECT count(*) FROM "Delegation" d JOIN "User" a ON a.id=d."delegateId" AND a."organizationId"=$1 JOIN "User" b ON b.id=d."delegatorId" AND b."organizationId"=$1 WHERE d.active AND $2 IN (a.id,b.id)),
         (SELECT count(*) FROM "LeaveBalanceAccount" a JOIN "LeaveType" l ON l.id=a."leaveTypeId" AND l."organizationId"=$1 WHERE a."userId"=$2 AND NOT a.frozen),
         (SELECT coalesce("displayName","firstName"||' '||"lastName") FROM "User" WHERE "organizationId"=$1 AND id=$3 AND status='ACTIVE' AND "deletedAt" IS NULL)"#)
         .bind(&u.org).bind(&target.id).bind(&target.manager).fetch_one(tx).await?;
        Ok(Self { requests, approvals, adjustments, delegations, balances, manager })
    }
    fn digest(&self, target: &Account, from: &str) -> Result<String> {
        let bytes = serde_json::to_vec(&(&target.id, &target.name, &target.manager, target.active, from, self))
            .map_err(|_| Problem::internal())?;
        Ok(format!("{:x}", Sha256::digest(bytes)))
    }
    fn page(&self, target: &Account, from: &str, reason: &str) -> Result<Response> {
        let hash = self.digest(target, from)?;
        let future = self.requests.iter().filter(|r| r.start.as_str() >= from).count();
        Ok(pages::layout(
            "Départ",
            html! {
                h1{"Départ de "(&target.name)}
                p{"L’accès sera coupé immédiatement. Les congés sont traités à partir du "(crate::calendar::compact_french_date(from))"."}
                ul{
                    li{(future)" demande(s) à annuler, avec restitution des réservations et consommations"}
                    li{(self.requests.len()-future)" demande(s) déjà commencée(s) à examiner manuellement"}
                    li{(self.approvals)" validation(s) et "(self.adjustments)" correction(s) de solde à réattribuer"}
                    li{(self.delegations)" délégation(s) à révoquer"}
                    li{(self.balances)" compte(s) de solde à geler"}
                    @if let Some(manager)=&self.manager{li{"Responsable informé du départ par messagerie interne · "(manager)}}
                }
                @for r in &self.requests{@if r.start.as_str()<from{
                    p{a href=(format!("/demandes/{}",r.id)){(&r.start)" – "(&r.end)}}
                }}
                form method="post" action=(PATH){
                    input type="hidden" name="userId" value=(&target.id);
                    input type="hidden" name="effectiveDate" value=(from);
                    input type="hidden" name="preview" value=(hash);
                    label{"Motif conservé dans le journal d’audit" textarea name="reason" maxlength="500"{(reason)}}
                    button name="action" value="offboard"{"Confirmer le départ"}
                    a href=(PATH){"Annuler"}
                }
            },
            true,
        ))
    }
}
async fn reassign(tx: &mut PgConnection, u: &User, target: &Account) -> Result<usize> {
    let steps=sqlx::query_as::<_,(String,String,String)>(r#"SELECT a.id,r.id,r."userId" FROM "ApprovalStep" a
      JOIN "LeaveRequest" r ON r.id=a."leaveRequestId" AND r."organizationId"=$1 JOIN "User" p ON p.id=r."userId" AND p."organizationId"=$1
      WHERE a.status='PENDING' AND a."approverUserId"=$2 ORDER BY a.id FOR UPDATE OF a"#).bind(&u.org).bind(&target.id).fetch_all(&mut *tx).await?;
    if steps.is_empty() {
        return Ok(0);
    }
    let mut candidates=sqlx::query_scalar::<_,String>(r#"SELECT p.id FROM "User" p LEFT JOIN "Delegation" d ON d."delegateId"=p.id AND d."delegatorId"=$2 AND d.active AND now() BETWEEN d."startsAt" AND d."endsAt"
        WHERE p."organizationId"=$1 AND p.status='ACTIVE' AND p."deletedAt" IS NULL AND (p.id=$3 OR d.id IS NOT NULL) ORDER BY d."endsAt" NULLS LAST,p.id"#)
        .bind(&u.org).bind(&target.id).bind(&target.manager).fetch_all(&mut *tx).await?;
    candidates.extend(acl::holders(tx, &u.org, "request.approve.any").await?);
    let mut moved = 0;
    for (step, request, owner) in steps {
        let Some(next) = candidates.iter().find(|&p| p != &target.id && p != &owner) else { continue };
        sqlx::query(r#"UPDATE "ApprovalStep" SET "approverUserId"=$1,"delegatedFromUserId"=$2 WHERE id=$3 AND status='PENDING' AND "approverUserId"=$2"#)
            .bind(next).bind(&target.id).bind(&step).execute(&mut *tx).await?;
        notify::notify(
            tx,
            &u.org,
            notify::Notice {
                user_id: next,
                kind: "approval_reassigned",
                title: "Pré-validation réaffectée",
                body: Some("Une pré-validation vous a été réaffectée suite au départ d’un responsable."),
                url: Some(&format!("/demandes/{request}")),
                key: Some(&format!("reassign:{step}:{}", target.id)),
                ..Default::default()
            },
        )
        .await?;
        drafts::event(
            tx,
            u,
            &request,
            "approval_reassigned",
            &json!({"stepId":step,"oldApproverId":target.id,"newApproverId":next,"reason":"approver_offboarded"}),
        )
        .await?;
        moved += 1;
    }
    Ok(moved)
}
async fn cancel(
    tx: &mut PgConnection,
    u: &User,
    ledger: &mut accounts::Ledger,
    r: &Request,
    from: &str,
    owner: &str,
) -> Result<()> {
    let next = actions::transition(r.status, Action::OffboardCancel)?;
    let changed = sqlx::query(
        r#"UPDATE "LeaveRequest" SET status=$1::text::"LeaveRequestStatus",version=version+1,"updatedAt"=now()
       WHERE id=$2 AND "organizationId"=$3 AND "userId"=$4 AND version=$5"#,
    )
    .bind(json!(next).as_str().ok_or_else(Problem::internal)?)
    .bind(&r.id)
    .bind(&u.org)
    .bind(owner)
    .bind(r.version)
    .execute(&mut *tx)
    .await?;
    if changed.rows_affected() != 1 {
        return Err(conflict("Le planning a changé. Vérifiez le départ."));
    }
    sqlx::query(r#"UPDATE "ApprovalStep" SET status='OBSOLETE' WHERE "leaveRequestId"=$1 AND status='PENDING'"#)
        .bind(&r.id)
        .execute(&mut *tx)
        .await?;
    drafts::changes::invalidate(tx, u, &r.id).await?;
    for (debit, reversal) in [("RESERVATION", "RESERVATION_RELEASE"), ("CONSUMPTION", "RESTITUTION")] {
        ledger.reverse_outstanding(tx, &r.id, debit, reversal, Some(&u.id), Some("Départ de la personne")).await?;
    }
    drafts::event(tx, u, &r.id, "cancelled_on_offboard", &json!({"effectiveDate":from})).await
}
struct Departure<'a> {
    date: &'a str,
    reason: Option<&'a str>,
    silent: bool,
    preview: Preview,
}
impl Departure<'_> {
    async fn apply(&self, tx: &mut PgConnection, u: &User, target: &Account, mode: Authority) -> Result<()> {
        if target.founder || target.id == u.id {
            return Err(denied());
        }
        if target.processed {
            return Ok(());
        }
        let (org, id) = (&u.org, &target.id);
        let moved = reassign(tx, u, target).await?;
        let (adjustments, orphans) = adjustments::reassign_for_offboarded(tx, org, id, &u.id).await?;
        let mut ledger = accounts::Ledger::new(org.clone());
        let mut ongoing = vec![];
        let mut dates = vec![];
        let mut cancelled = 0;
        for r in &self.preview.requests {
            if r.start.as_str() < self.date {
                ongoing.push(&r.id);
                continue;
            }
            cancel(tx, u, &mut ledger, r, self.date, id).await?;
            cancelled += 1;
            if r.status != Status::Draft {
                dates.push(format!(
                    "{} – {}",
                    crate::calendar::compact_french_date(&r.start),
                    crate::calendar::compact_french_date(&r.end)
                ));
            }
        }
        ledger.settle_closed_accounts(tx).await?;
        let delegations=sqlx::query(r#"UPDATE "Delegation" d SET active=false FROM "User" a,"User" b
         WHERE d.active AND d."delegateId"=a.id AND d."delegatorId"=b.id AND a."organizationId"=$1 AND b."organizationId"=$1 AND $2 IN (a.id,b.id)"#)
         .bind(org).bind(id).execute(&mut *tx).await?.rows_affected();
        let frozen = sqlx::query(
            r#"UPDATE "LeaveBalanceAccount" a SET frozen=true,"frozenAt"=now() FROM "LeaveType" l
            WHERE l.id=a."leaveTypeId" AND l."organizationId"=$1 AND a."userId"=$2 AND NOT a.frozen"#,
        )
        .bind(org)
        .bind(id)
        .execute(&mut *tx)
        .await?
        .rows_affected();
        let sessions = target.disconnect(tx).await?;
        target.status(tx, u, mode, false).await?;
        sqlx::query(r#"UPDATE "User" SET "offboardingProcessedAt"=now() WHERE "organizationId"=$1 AND id=$2"#)
            .bind(org)
            .bind(id)
            .execute(&mut *tx)
            .await?;
        if !self.silent && self.preview.manager.is_some() {
            let mut body = format!(
                "Le compte de {} a été désactivé. {} absence(s) à venir annulée(s) et restituée(s). {adjustments} correction(s) réaffectée(s), {frozen} compte(s) de solde gelé(s).",
                target.name,
                dates.len()
            );
            if !dates.is_empty() {
                body.push_str(&format!(" Dates · {}.", dates.join(", ")))
            }
            let started = self
                .preview
                .requests
                .iter()
                .filter(|r| r.start.as_str() < self.date && r.status != Status::Draft)
                .count();
            if started > 0 {
                body.push_str(&format!(" {started} absence(s) déjà commencée(s) à traiter manuellement."))
            }
            sqlx::query(r#"INSERT INTO "Message"(id,"organizationId","senderId","recipientId",subject,body,"sentAt")
              SELECT $1,$2,$3,id,$5,$6,now() FROM "User" WHERE "organizationId"=$2 AND id=$4 AND status='ACTIVE' AND "deletedAt" IS NULL"#)
                .bind(Uuid::new_v4().simple().to_string()).bind(org).bind(&u.id).bind(&target.manager).bind(format!("Départ de {}",target.name)).bind(body).execute(&mut *tx).await?;
        }
        notify::audit(tx,org,Some(&u.id),"user.deactivate","user",id,json!({"effectiveDate":self.date,"reason":self.reason,"cancelledRequests":cancelled,"straddlingRequests":ongoing,"revokedDelegations":delegations,"frozenAccounts":frozen,"purgedSessions":sessions,"orphanApprovalSteps":moved,"reassignedBalanceAdjustments":adjustments,"orphanedBalanceAdjustments":orphans})).await
    }
}
pub(super) async fn process(
    tx: &mut PgConnection,
    u: &User,
    target: &Account,
    mode: Authority,
    reason: &str,
    silent: bool,
) -> Result<()> {
    if target.processed {
        return Ok(());
    }
    let date = today(u);
    let preview = Preview::load(tx, u, target, &date).await?;
    Departure { date: &date, reason: Some(reason), silent, preview }.apply(tx, u, target, mode).await
}
pub(super) async fn handle(app: &App, u: User, f: Fields) -> Result<Response> {
    let mode = app.config.authority;
    store::serializable(&app.config.pool, &(u, f, mode), |tx, (u, f, mode)| {
        Box::pin(async move {
            let founder = require(tx, u, false).await?;
            let target = Account::lock(tx, u, f.text("userId", 191, true)?, founder).await?;
            if target.id == u.id || target.founder {
                return Err(denied());
            }
            if target.processed {
                return Ok(Redirect::to(PATH).into_response());
            }
            let date = today(u);
            let from = f.raw("effectiveDate").filter(|d| !d.is_empty()).unwrap_or(&date);
            if !crate::people::is_valid_iso_date(from) {
                return Err(invalid("Date d’effet invalide."));
            }
            let reason = f.text("reason", 500, false)?;
            let preview = Preview::load(tx, u, &target, from).await?;
            if f.get("action") == "preview" {
                return preview.page(&target, from, reason);
            }
            if f.get("preview") != preview.digest(&target, from)? {
                return Err(conflict("Le dossier a changé. Vérifiez à nouveau les conséquences du départ."));
            }
            Departure { date: from, reason: (!reason.is_empty()).then_some(reason), silent: false, preview }
                .apply(tx, u, &target, *mode)
                .await?;
            Ok(Redirect::to(PATH).into_response())
        })
    })
    .await
}
async fn repair(tx: &mut PgConnection, org: &str, id: &str, mode: Authority) -> Result<()> {
    let actors = acl::holders(tx, org, "user.manage").await?;
    let row=sqlx::query(r#"SELECT u.id,u.role::text,u."mustChangePassword",u."firstName",u."lastName",u."displayName",u.email,u."birthDate",u."birthdayVisible",
        t.id AS team,o.timezone,o.settings,o."messagingEnabled",f."values" AS flags,f."legacyDefaults"
        FROM "User" u JOIN "Organization" o ON o.id=u."organizationId"
        LEFT JOIN "OrganizationFeatureConfig" f ON f."organizationId"=o.id LEFT JOIN "Team" t ON t.id=u."primaryTeamId" AND t."organizationId"=o.id
        WHERE u."organizationId"=$1 AND u.id=ANY($2) AND u.status='ACTIVE' AND NOT u."mustChangePassword" AND u."deletedAt" IS NULL ORDER BY u."createdAt",u.id LIMIT 1"#)
        .bind(org).bind(&actors).fetch_optional(&mut *tx).await?.ok_or_else(denied)?;
    let u = auth::actor(&row, row.try_get("id")?, org.into(), row.try_get("email")?)?;
    let founder = require(tx, &u, false).await?;
    let target = Account::lock(tx, &u, id, founder).await?;
    if target.active || target.processed {
        return Ok(());
    }
    process(tx, &u, &target, mode, "sweep_nocturne", false).await
}
pub(in crate::web) async fn sweep(c: &Config) -> Result<Value> {
    let rows=sqlx::query_as::<_,(String,String)>(r#"SELECT "organizationId",id FROM "User" WHERE status='DISABLED' AND "offboardingProcessedAt" IS NULL AND "deletedAt" IS NULL ORDER BY "organizationId",id"#)
        .fetch_all(&c.pool).await?;
    let pending = rows.len();
    let mut failed = 0usize;
    for (org, id) in rows {
        if store::serializable(&c.pool, &(org, id, c.authority), |tx, (org, id, mode)| {
            Box::pin(repair(tx, org, id, *mode))
        })
        .await
        .is_err()
        {
            failed += 1
        }
    }
    Ok(json!({"pending":pending,"ok":pending-failed,"failed":failed}))
}
