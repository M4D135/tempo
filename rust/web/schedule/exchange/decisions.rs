use super::*;
use ShiftSwapAction as Action;
use ShiftSwapStatus as Status;
use SwapInvalidationReason as Reason;

async fn find(tx: &mut PgConnection, org: &str, id: &str) -> Result<Swap> {
    let row=sqlx::query_scalar(r#"SELECT to_jsonb(s) FROM "ShiftSwapRequest" s JOIN "Team" t ON t.id=s."teamId" AND t."organizationId"=s."organizationId"
      JOIN "User" a ON a.id=s."requesterId" AND a."organizationId"=s."organizationId"
      JOIN "User" b ON b.id=s."recipientId" AND b."organizationId"=s."organizationId"
      WHERE s."organizationId"=$1 AND s.id=$2"#).bind(org).bind(id).fetch_optional(tx).await?.ok_or_else(missing)?;
    Swap::parse(row)
}
async fn invalidate(tx: &mut PgConnection, s: &Swap, reason: Reason, at: i64, actor: Option<&str>) -> Result<bool> {
    let org = &s.record.organization_id;
    let n=sqlx::query(r#"UPDATE "ShiftSwapRequest" SET status='STALE',version=version+1,"invalidationReason"=$4,"invalidatedAt"=to_timestamp($5::bigint/1000.0) AT TIME ZONE 'UTC'
        WHERE "organizationId"=$1 AND id=$2 AND version=$3 AND status IN ('PEER_PENDING','MANAGER_PENDING')"#)
        .bind(org).bind(&s.id).bind(s.version).bind(if reason==Reason::Started{"STARTED"}else{"MODIFIED"}).bind(at).execute(&mut *tx).await?.rows_affected();
    if n == 0 {
        return Ok(false);
    }
    let v = s.version + 1;
    audit(tx, org, actor, "planning.swap_invalidated", "team_planning", &s.id, json!({"reason":reason,"version":v}))
        .await?;
    let title = if reason == Reason::Started {
        "L’échange a expiré au début du premier service"
    } else {
        "Le planning a changé, l’échange n’est plus valable"
    };
    inform(tx, org, &s.people(), (&s.id, v), "planning_swap_invalidated", title, &s.record.team_id).await?;
    Ok(true)
}
pub(super) async fn related(
    tx: &mut PgConnection,
    u: &User,
    team: &str,
    ids: &[&str],
    except: Option<&str>,
    propose: bool,
) -> Result<u32> {
    let others=sqlx::query_scalar::<_,Value>(r#"SELECT to_jsonb(s) FROM "ShiftSwapRequest" s
        WHERE "organizationId"=$1 AND "teamId"=$2 AND status IN ('PEER_PENDING','MANAGER_PENDING') AND id IS DISTINCT FROM $4::text
          AND ("offeredShiftId"=ANY($3) OR "requestedShiftId"=ANY($3)) ORDER BY id FOR UPDATE"#)
        .bind(&u.org).bind(team).bind(ids).bind(except).fetch_all(&mut *tx).await?;
    let mut count = 0;
    for v in others {
        let s = Swap::parse(v)?;
        let now = Utc::now().timestamp_millis();
        let reason = if propose {
            let rows = services(tx, &u.org, team, &s.ids(), false).await?;
            let (a, b) = s.pair(&rows)?;
            s.reason(a, b, now).ok_or_else(|| {
                conflict("swap_exists", "Un de ces services fait déjà l’objet d’un échange en attente.")
            })?
        } else {
            Reason::Modified
        };
        if invalidate(tx, &s, reason, now, Some(&u.id)).await? {
            count += 1;
        }
    }
    Ok(count)
}
pub(super) async fn propose(tx: &mut PgConnection, u: &User, f: &Fields) -> Result<Response> {
    let team = f.text("teamId", 128, true)?;
    let offered = f.text("offeredShiftId", 128, true)?;
    let requested = f.text("requestedShiftId", 128, true)?;
    if offered == requested {
        return Err(invalid("same_shift", "Choisissez deux services distincts."));
    }
    let message = f.text("message", 500, false)?;
    let ids = [offered, requested];
    let rows = locked(tx, &u.org, team, &ids, &[], Some(u)).await?;
    feature(tx, &u.org, team).await?;
    let a = &rows[offered];
    let b = &rows[requested];
    if a.shift().user_id != u.id || b.shift().user_id == u.id {
        return Err(Problem::denied("Choisissez votre service et celui d’un collègue."));
    }
    if a.stored.version != version(f, "offeredVersion")? || b.stored.version != version(f, "requestedVersion")? {
        return Err(shifted());
    }
    related(tx, u, team, &ids, None, true).await?;
    let peer = b.shift().user_id.as_str();
    Context::load(tx, &u.org, a, Some(b), &[&u.id, peer]).await?.swap(a, b, true)?;
    let id = Uuid::new_v4().simple().to_string();
    sqlx::query(r#"INSERT INTO "ShiftSwapRequest"(id,"organizationId","teamId","requesterId","recipientId","offeredShiftId","requestedShiftId","offeredShiftVersion","requestedShiftVersion",message)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,NULLIF($10,''))"#)
        .bind(&id).bind(&u.org).bind(team).bind(&u.id).bind(peer).bind(offered).bind(requested).bind(a.stored.version).bind(b.stored.version).bind(message).execute(&mut *tx).await?;
    audit(
        tx,
        &u.org,
        Some(&u.id),
        "planning.swap_requested",
        "team_planning",
        &id,
        json!({"offeredShiftId":offered,"requestedShiftId":requested}),
    )
    .await?;
    inform(tx, &u.org, &[peer], (&id, 1), "planning_swap_requested", "Un échange de créneau vous est proposé", team)
        .await?;
    Ok(back(team))
}
async fn inform_managers(tx: &mut PgConnection, s: &Swap) -> Result<()> {
    let org = &s.record.organization_id;
    let team = &s.record.team_id;
    let ids=sqlx::query_scalar::<_,String>(r#"SELECT u.id FROM "Team" t JOIN "User" u ON u."organizationId"=t."organizationId"
      WHERE t.id=$1 AND t."organizationId"=$2 AND u.status='ACTIVE' AND u."deletedAt" IS NULL AND u.id<>ALL($3)
      AND (t."managerId"=u.id OR EXISTS(SELECT FROM "TeamRuleEditor" e WHERE e."teamId"=t.id AND e."userId"=u.id AND e.role IN ('OWNER','DEPUTY')))"#)
       .bind(team).bind(org).bind(s.people().as_slice()).fetch_all(&mut *tx).await?;
    for id in ids {
        if acl::active_permissions(tx, org, &id, false)
            .await?
            .is_some_and(|p| p.contains("team.manage") || p.contains("coverage.rule.manage.assigned"))
        {
            inform(
                tx,
                org,
                &[&id],
                (&s.id, s.version + 1),
                "planning_swap_manager",
                "Un échange accepté par les salariés attend votre validation",
                team,
            )
            .await?;
        }
    }
    Ok(())
}
async fn expired(tx: &mut PgConnection, s: &Swap, reason: Reason, u: &User) -> Result<Response> {
    invalidate(tx, s, reason, Utc::now().timestamp_millis(), Some(&u.id)).await?;
    // Une réponse 409 est un résultat valide de la transaction. L'invalidation doit rester enregistrée.
    Ok(if reason == Reason::Started {
        conflict("shift_changed", "Le premier service a commencé. Cet échange a expiré.")
    } else {
        shifted()
    }
    .into_response())
}
pub(super) async fn respond(tx: &mut PgConnection, u: &User, f: &Fields) -> Result<Response> {
    let action: Action = serde_json::from_value(json!(f.get("action")))
        .map_err(|_| invalid("invalid_action", "Réponse à l’échange inconnue."))?;
    let s = find(tx, &u.org, f.text("id", 128, true)?).await?;
    let team = &s.record.team_id;
    let rows = locked(tx, &u.org, team, &s.ids(), &s.people(), Some(u)).await?;
    let (a, b) = s.pair(&rows)?;
    let manager = matches!(action, Action::ManagerApprove | Action::ManagerDecline);
    if manager {
        db::require(tx, u, team, true).await?;
        if s.people().contains(&u.id.as_str()) {
            return Err(Problem::denied("Un autre responsable doit décider de cet échange."));
        }
    } else if (if action == Action::Cancel { &s.record.requester_id } else { &s.record.recipient_id }) != &u.id {
        return Err(Problem::denied("Seuls les participants peuvent répondre à cet échange."));
    }
    if version(f, "version")? != s.version {
        return Err(outdated());
    }
    let status = next_shift_swap_status(s.status, action).map_err(|_| outdated())?;
    if let Some(reason) = s.reason(a, b, Utc::now().timestamp_millis()) {
        return expired(tx, &s, reason, u).await;
    }
    let mut data = json!({"status":status,"version":s.version+1});
    if matches!(action, Action::PeerAccept | Action::ManagerApprove) {
        let issues = Context::load(tx, &u.org, a, Some(b), &s.people()).await?.swap(a, b, false)?;
        if manager {
            exception(&mut data, &issues, f)?
        }
    }
    if status == Status::Approved {
        if let Some(reason) = s.reason(a, b, Utc::now().timestamp_millis()) {
            return expired(tx, &s, reason, u).await;
        }
        move_service(tx, &u.org, a, &s.record.recipient_id).await?;
        move_service(tx, &u.org, b, &s.record.requester_id).await?;
        related(tx, u, team, &s.ids(), Some(&s.id), false).await?;
    }
    let status_text = serde_json::from_value::<String>(json!(status)).map_err(|_| Problem::internal())?;
    let n = sqlx::query(
        r#"UPDATE "ShiftSwapRequest" SET status=$4::text::"ShiftSwapStatus",version=version+1,
       "peerRespondedAt"=CASE WHEN $5 THEN now() ELSE "peerRespondedAt" END,
       "decidedAt"=CASE WHEN $6::text IS NULL THEN "decidedAt" ELSE now() END,"decidedById"=coalesce($6,"decidedById")
       WHERE id=$1 AND "organizationId"=$2 AND version=$3 AND status IN ('PEER_PENDING','MANAGER_PENDING')"#,
    )
    .bind(&s.id)
    .bind(&u.org)
    .bind(s.version)
    .bind(&status_text)
    .bind(!manager && action != Action::Cancel)
    .bind(manager.then_some(&u.id))
    .execute(&mut *tx)
    .await?
    .rows_affected();
    if n != 1 {
        return Err(outdated());
    }
    audit(tx, &u.org, Some(&u.id), &format!("planning.swap_{}", f.get("action")), "team_planning", &s.id, data).await?;
    let title = match status {
        Status::Approved => "L’échange est validé et le planning est mis à jour",
        Status::ManagerPending => "Votre échange attend la validation du responsable",
        _ => "Une réponse à votre échange a été enregistrée",
    };
    inform(
        tx,
        &u.org,
        &s.people(),
        (&s.id, s.version + 1),
        &format!("planning_swap_{}", status_text.to_lowercase()),
        title,
        team,
    )
    .await?;
    if status == Status::ManagerPending {
        inform_managers(tx, &s).await?
    }
    Ok(back(team))
}

pub(in crate::web) async fn expire(pool: &PgPool, at: chrono::DateTime<Utc>) -> Result<Value> {
    let mut examined = 0;
    let mut invalidated = 0;
    let mut failed = 0;
    let orgs = sqlx::query_scalar::<_, String>(r#"SELECT id FROM "Organization" ORDER BY id"#).fetch_all(pool).await?;
    for org in orgs {
        let ids=sqlx::query_scalar::<_,String>(r#"SELECT s.id FROM "ShiftSwapRequest" s
            JOIN "TeamShift" a ON s."offeredShiftId"=a.id AND a."organizationId"=s."organizationId" AND a."teamId"=s."teamId"
            JOIN "TeamShift" b ON s."requestedShiftId"=b.id AND b."organizationId"=s."organizationId" AND b."teamId"=s."teamId"
            JOIN "TeamPlanningDraft" x ON x.id=a."draftId" AND x."organizationId"=s."organizationId" AND x."teamId"=s."teamId"
            JOIN "TeamPlanningDraft" y ON y.id=b."draftId" AND y."organizationId"=s."organizationId" AND y."teamId"=s."teamId"
            WHERE s."organizationId"=$1 AND s.status IN ('PEER_PENDING','MANAGER_PENDING')
            AND (a."startsAt"<=$2 OR b."startsAt"<=$2 OR NOT a.active OR NOT b.active OR x.status<>'PUBLISHED' OR y.status<>'PUBLISHED'
              OR a.version<>s."offeredShiftVersion" OR b.version<>s."requestedShiftVersion" OR a."userId"<>s."requesterId" OR b."userId"<>s."recipientId")
            ORDER BY s."createdAt",s.id LIMIT 200"#).bind(&org).bind(PgCivil(at.naive_utc())).fetch_all(pool).await?;
        examined += ids.len();
        for id in ids {
            let r = store::serializable(pool, &(&org, id, at.timestamp_millis()), |tx, (org, id, now)| {
                Box::pin(async move {
                    let s = find(tx, org, id).await?;
                    if !matches!(s.status, Status::PeerPending | Status::ManagerPending) {
                        return Ok(false);
                    }
                    let rows = locked(tx, org, &s.record.team_id, &s.ids(), &s.people(), None).await?;
                    let (a, b) = s.pair(&rows)?;
                    if let Some(reason) = s.reason(a, b, *now) {
                        invalidate(tx, &s, reason, *now, None).await
                    } else {
                        Ok(false)
                    }
                })
            })
            .await;
            match r {
                Ok(true) => invalidated += 1,
                Ok(false) => (),
                Err(_) => failed += 1,
            }
        }
    }
    Ok(json!({"examined":examined,"invalidated":invalidated,"failed":failed}))
}
