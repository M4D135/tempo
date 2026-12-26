use super::*;
use crate::privacy::*;

async fn organization(tx: &mut PgConnection, org: &str, apply: bool) -> Result<Value> {
    let rows=sqlx::query(r#"SELECT r.id,r."userId",r.version,
      EXISTS(SELECT FROM "LeaveBalanceTransaction" WHERE "requestId"=r.id) AS ledger,
      EXISTS(SELECT FROM "ApprovalStep" WHERE "leaveRequestId"=r.id AND status='PENDING') AS pending,
      EXISTS(SELECT FROM "LeaveHandover" WHERE "requestId"=r.id) AS relay,
      (SELECT jsonb_agg(jsonb_build_object('type',e.type,'data',e.data) ORDER BY e."createdAt",e.id)
       FROM "LeaveRequestEvent" e WHERE e."requestId"=r.id AND e.type IN ($2,$3)) events
      FROM "LeaveRequest" r WHERE r."organizationId"=$1 AND EXISTS(SELECT FROM "LeaveRequestEvent" e WHERE e."requestId"=r.id AND e.type=$2)
      ORDER BY r.id"#)
      .bind(org).bind(TRANSFERRED_ON_OFFBOARD_EVENT).bind(TRANSFER_REVERTED_EVENT).fetch_all(&mut *tx).await?;
    let mut skipped = json!(empty_skip_counts());
    let mut reverted = 0;
    for r in &rows {
        let events = serde_json::from_value::<Vec<RequestEvent>>(r.try_get("events")?).map_err(|_| invalid())?;
        let origin = if let Some(source) = transfer_origin_id(&events) {
            // Ne lire que ces deux indicateurs pour classer un ancien transfert hors organisation.
            sqlx::query_as::<_, (String, bool)>(
                r#"SELECT "organizationId","deletedAt" IS NOT NULL FROM "User" WHERE id=$1"#,
            )
            .bind(source)
            .fetch_optional(&mut *tx)
            .await?
            .map(|(organization_id, deleted)| TransferRepairOrigin { organization_id, deleted })
        } else {
            None
        };
        let decision = classify_transferred_request(&TransferredRequestFacts {
            organization_id: org.into(),
            user_id: r.try_get("userId")?,
            events,
            origin,
            ledger_entries: u64::from(r.try_get::<bool, _>("ledger")?),
            pending_approval_steps: u64::from(r.try_get::<bool, _>("pending")?),
            has_handover: r.try_get("relay")?,
        });
        match decision {
            TransferRepairDecision::Skip { reason, .. } => {
                let name = json!(reason);
                let key = name.as_str().ok_or_else(invalid)?;
                skipped[key] = json!(skipped[key].as_u64().ok_or_else(invalid)? + 1);
            }
            TransferRepairDecision::Revert { holder_id, author_id, .. } => {
                reverted += 1;
                if !apply {
                    continue;
                }
                let id = r.try_get::<&str, _>("id")?;
                let result=sqlx::query(r#"UPDATE "LeaveRequest" SET "userId"=$1,"updatedAt"=now() WHERE id=$2 AND "organizationId"=$3 AND "userId"=$4 AND version=$5
                   AND EXISTS(SELECT FROM "User" u WHERE u.id=$1 AND u."organizationId"=$3 AND u."deletedAt" IS NULL)"#)
                   .bind(&author_id).bind(id).bind(org).bind(&holder_id).bind(r.try_get::<i32,_>("version")?).execute(&mut *tx).await?;
                if result.rows_affected() != 1 {
                    return Err(invalid());
                }
                sqlx::query(r#"INSERT INTO "LeaveRequestEvent"(id,"requestId",type,data) VALUES($1,$2,$3,$4)"#)
                    .bind(Uuid::new_v4().simple().to_string())
                    .bind(id)
                    .bind(TRANSFER_REVERTED_EVENT)
                    .bind(json!({"fromUserId":holder_id,"toUserId":author_id}))
                    .execute(&mut *tx)
                    .await?;
            }
        }
    }
    if apply
        && (reverted > 0
            || !sqlx::query_scalar::<_, bool>(
                r#"SELECT EXISTS(SELECT FROM "AuditEvent" WHERE "organizationId"=$1 AND action=$2)"#,
            )
            .bind(org)
            .bind(TRANSFER_REVERTED_ACTION)
            .fetch_one(&mut *tx)
            .await?)
    {
        notify::audit(
            tx,
            org,
            None,
            TRANSFER_REVERTED_ACTION,
            "organization",
            org,
            json!({"reverted":reverted,"skipped":skipped}),
        )
        .await?;
    }
    Ok(json!({"reverted":reverted,"examined":rows.len(),"skipped":skipped}))
}
pub(super) async fn run(c: &Config, args: &[String]) -> Result<Value> {
    let apply = Options::parse(args, &[], &["--apply"])?.has("--apply");
    confirm_target(c, "TEMPO_CONFIRM_TRANSFER_REPAIR").await?;
    let orgs=sqlx::query_scalar::<_,String>(r#"SELECT DISTINCT r."organizationId" FROM "LeaveRequest" r JOIN "LeaveRequestEvent" e ON e."requestId"=r.id WHERE e.type=$1 ORDER BY 1"#)
        .bind(TRANSFERRED_ON_OFFBOARD_EVENT).fetch_all(&c.pool).await?;
    let mut out =
        json!({"apply":apply,"organizations":orgs.len(),"examined":0,"reverted":0,"skipped":empty_skip_counts()});
    for org in orgs {
        let result = store::serializable(&c.pool, &(org, apply), |tx, (org, apply)| {
            Box::pin(async move { organization(tx, org, *apply).await })
        })
        .await?;
        for key in ["examined", "reverted"] {
            out[key] = json!(out[key].as_u64().unwrap_or_default() + result[key].as_u64().unwrap_or_default());
        }
        for (k, v) in result["skipped"].as_object().ok_or_else(invalid)? {
            out["skipped"][k] = json!(out["skipped"][k].as_u64().unwrap_or_default() + v.as_u64().unwrap_or_default());
        }
    }
    Ok(out)
}
