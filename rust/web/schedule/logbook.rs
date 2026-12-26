//! Chaque lecture se rapporte à une version immuable. Le texte de la relève
//! reste dans le cahier et ne figure ni dans les notifications ni dans l'audit.
use super::*;
use crate::equity::{ShiftHandoverContent as Text, parse_shift_handover_content, validate_handover_date};
use notify::{Notice, audit, notify};
mod views;
pub(in crate::web) use views::page;
const KEY: &str = "shift_handovers";
const PAGE: &str = "/releve";
fn url(team: &str, day: &str) -> String {
    let q =
        url::form_urlencoded::Serializer::new(String::new()).extend_pairs([("teamId", team), ("date", day)]).finish();
    format!("{PAGE}?{q}")
}
fn missing() -> Problem {
    Problem::rule(StatusCode::NOT_FOUND, "not_found", "Relève ou version publiée introuvable.")
}
fn stale_note() -> Problem {
    conflict("stale_handover", "La relève a changé. Relisez la dernière version.")
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Content {
    #[serde(flatten)]
    text: Text,
    slot_code: Option<String>,
    slot_label: Option<String>,
}
#[derive(Deserialize)]
struct Note {
    id: String,
    version: i32,
    #[serde(flatten)]
    content: Content,
}
async fn readers(tx: &mut PgConnection, org: &str, team: &str, day: &str, only: Option<&str>) -> Result<Vec<String>> {
    Ok(sqlx::query_scalar(r#"SELECT u.id FROM "User" u JOIN "Team" t ON t.id=$2 AND t."organizationId"=u."organizationId" AND t.active
      WHERE u."organizationId"=$1 AND u.status='ACTIVE' AND u."deletedAt" IS NULL AND ($4::text IS NULL OR u.id=$4)
      AND (u."primaryTeamId"=$2 OR EXISTS(SELECT FROM "TeamMembership" m WHERE m."teamId"=$2 AND m."userId"=u.id
       AND (m."startDate" IS NULL OR m."startDate"::date<=$3::text::date) AND (m."endDate" IS NULL OR m."endDate"::date>=$3::text::date))
       OR EXISTS(SELECT FROM "TeamShift" s JOIN "TeamPlanningDraft" d ON d.id=s."draftId" AND d."organizationId"=$1 AND d."teamId"=$2 AND d.status='PUBLISHED'
       WHERE s."organizationId"=$1 AND s."teamId"=$2 AND s."userId"=u.id AND s.active AND s.date=$3)) ORDER BY u.id"#)
       .bind(org).bind(team).bind(day).bind(only).fetch_all(tx).await?)
}
async fn access(tx: &mut PgConnection, u: &User, team: &str, day: &str) -> Result<db::Team> {
    let t = db::require(tx, u, team, false).await?;
    if !t.manage && readers(tx, &u.org, team, day, Some(&u.id)).await?.is_empty() {
        return Err(Problem::denied(
            "La relève est réservée aux responsables et aux personnes rattachées ou en service dans l’équipe ce jour-là.",
        ));
    }
    Ok(t)
}
async fn slots(tx: &mut PgConnection, org: &str, team: &str, day: &str) -> Result<Vec<(String, String)>> {
    let rows=sqlx::query_as::<_,(String,i32,i32,i32)>(r#"SELECT "slotCode","startMinute","endMinute","endDayOffset" FROM (
      SELECT DISTINCT ON (s."slotCode") s."slotCode",s."startMinute",s."endMinute",s."endDayOffset" FROM "TeamShift" s
      JOIN "TeamPlanningDraft" d ON d.id=s."draftId" AND d."organizationId"=$1 AND d."teamId"=$2 AND d.status='PUBLISHED'
      WHERE s."organizationId"=$1 AND s."teamId"=$2 AND s.active AND s.date=$3 ORDER BY s."slotCode",s.id) q ORDER BY "startMinute","slotCode""#)
      .bind(org).bind(team).bind(day).fetch_all(tx).await?;
    Ok(rows
        .into_iter()
        .map(|(code, a, b, offset)| {
            let label = format!(
                "{code} · {} → {}{}",
                workspace::hhmm(a),
                workspace::hhmm(b),
                if offset == 1 { " (+1 j)" } else { "" }
            );
            (code, label)
        })
        .collect())
}
async fn write(tx: &mut PgConnection, u: &User, f: &Fields, team: &str, day: &str) -> Result<String> {
    db::lock(tx, u, team, &[], Some(KEY)).await?;
    let text=parse_shift_handover_content(&json!({"title":f.get("title"),"instructions":f.get("instructions"),"incidents":f.get("incidents"),"followUp":f.get("followUp")})).map_err(domain)?;
    let id = f.text("id", 128, false)?;
    let old = if id.is_empty() {
        None
    } else {
        let row=sqlx::query(r#"SELECT "workDate","slotCode","slotLabel",version FROM "ShiftHandover" WHERE id=$1 AND "organizationId"=$2 AND "teamId"=$3 FOR UPDATE"#)
          .bind(id).bind(&u.org).bind(team).fetch_optional(&mut *tx).await?.ok_or_else(missing)?;
        if row.try_get::<&str, _>("workDate")? != day {
            return Err(invalid("handover_date_fixed", "La date d’une relève ne peut pas être modifiée."));
        }
        if row.try_get::<i32, _>("version")? != f.number("expectedVersion", 1, i32::MAX - 1)? {
            return Err(stale_note());
        }
        Some(row)
    };
    let code = f.text("slotCode", 80, false)?;
    let label = if code.is_empty() {
        None
    } else if let Some((_, label)) = slots(tx, &u.org, team, day).await?.into_iter().find(|(key, _)| key == code) {
        Some(label)
    } else if let Some(r) = &old
        && r.try_get::<Option<&str>, _>("slotCode")? == Some(code)
    {
        r.try_get("slotLabel")?
    } else {
        return Err(invalid("invalid_handover_slot", "Choisissez un service publié pour cette journée."));
    };
    let (id, version) = if let Some(row) = old {
        let v = row.try_get::<i32, _>("version")?;
        let n=sqlx::query(r#"UPDATE "ShiftHandover" SET "slotCode"=NULLIF($5,''),"slotLabel"=$6,title=$7,instructions=$8,incidents=$9,"followUp"=$10,status='DRAFT',version=version+1,"updatedAt"=now()
         WHERE id=$1 AND "organizationId"=$2 AND "teamId"=$3 AND version=$4"#)
         .bind(id).bind(&u.org).bind(team).bind(v).bind(code).bind(label).bind(text.title).bind(text.instructions).bind(text.incidents).bind(text.follow_up).execute(&mut *tx).await?.rows_affected();
        if n != 1 {
            return Err(stale_note());
        }
        (id.to_owned(), v + 1)
    } else {
        let id = Uuid::new_v4().simple().to_string();
        sqlx::query(r#"INSERT INTO "ShiftHandover"(id,"organizationId","teamId","workDate","slotCode","slotLabel",title,instructions,incidents,"followUp","createdById","updatedAt")
         VALUES($1,$2,$3,$4,NULLIF($5,''),$6,$7,$8,$9,$10,$11,now())"#).bind(&id).bind(&u.org).bind(team).bind(day).bind(code).bind(label).bind(text.title).bind(text.instructions).bind(text.incidents).bind(text.follow_up).bind(&u.id).execute(&mut *tx).await?;
        (id, 1)
    };
    audit(
        tx,
        &u.org,
        Some(&u.id),
        "shift_handover.saved",
        "ShiftHandover",
        &id,
        json!({"teamId":team,"workDate":day,"version":version}),
    )
    .await?;
    Ok(id)
}
async fn publish(tx: &mut PgConnection, u: &User, f: &Fields, team: &str, day: &str) -> Result<String> {
    db::lock(tx, u, team, &[], Some(KEY)).await?;
    let id = f.text("id", 128, true)?;
    let version = f.number("expectedVersion", 1, i32::MAX)?;
    sqlx::query(r#"SELECT id FROM "ShiftHandover" WHERE "organizationId"=$1 AND "teamId"=$2 AND "workDate"=$3 AND id=$4 AND version=$5 FOR UPDATE"#)
      .bind(&u.org).bind(team).bind(day).bind(id).bind(version).fetch_optional(&mut *tx).await?.ok_or_else(stale_note)?;
    let rev = Uuid::new_v4().simple().to_string();
    let n=sqlx::query(r#"INSERT INTO "ShiftHandoverRevision"(id,"handoverId",version,"slotCode","slotLabel",title,instructions,incidents,"followUp","publishedAt","publishedById")
        SELECT $1,id,version,"slotCode","slotLabel",title,instructions,incidents,"followUp",now(),$2 FROM "ShiftHandover" WHERE id=$3 AND "organizationId"=$4 AND "teamId"=$5 AND version=$6
        ON CONFLICT ("handoverId",version) DO NOTHING"#).bind(&rev).bind(&u.id).bind(id).bind(&u.org).bind(team).bind(version).execute(&mut *tx).await?.rows_affected();
    if n == 0 {
        return Ok(id.to_owned());
    }
    sqlx::query(r#"UPDATE "ShiftHandover" SET status='PUBLISHED',"publishedAt"=now(),"updatedAt"=now() WHERE id=$1 AND "organizationId"=$2 AND "teamId"=$3"#)
        .bind(id).bind(&u.org).bind(team).execute(&mut *tx).await?;
    let link = format!("{}#releve-{id}", url(team, day));
    for person in readers(tx, &u.org, team, day, None).await? {
        let actor = User { id: person.clone(), ..u.clone() };
        match access(tx, &actor, team, day).await {
            Ok(_) => (),
            Err(Problem(StatusCode::NOT_FOUND | StatusCode::FORBIDDEN, ..)) => continue,
            Err(e) => return Err(e),
        }
        let key = format!("shift-handover:{rev}:{person}");
        notify(
            tx,
            &u.org,
            Notice {
                user_id: &person,
                kind: "shift_handover_published",
                title: "Une relève d’équipe est à lire",
                body: None,
                url: Some(&link),
                key: Some(&key),
                email_request_id: None,
            },
        )
        .await?;
    }
    audit(
        tx,
        &u.org,
        Some(&u.id),
        "shift_handover.published",
        "ShiftHandover",
        id,
        json!({"teamId":team,"revisionId":rev,"version":version}),
    )
    .await?;
    Ok(id.to_owned())
}
async fn revision(tx: &mut PgConnection, u: &User, f: &Fields, team: &str, day: &str) -> Result<String> {
    let withdraw = f.get("action") == "withdraw";
    if withdraw {
        db::lock(tx, u, team, &[], None).await?;
    } else {
        access(tx, u, team, day).await?;
    }
    let revision = f.text("revisionId", 128, true)?;
    let (id, version, removed, raw) = sqlx::query_as::<_, (String, i32, bool, Value)>(
        r#"SELECT h.id,r.version,r."withdrawnAt" IS NOT NULL,to_jsonb(r)
      FROM "ShiftHandoverRevision" r JOIN "ShiftHandover" h ON h.id=r."handoverId"
      WHERE h."organizationId"=$1 AND h."teamId"=$2 AND h."workDate"=$3 AND r.id=$4 FOR UPDATE OF r"#,
    )
    .bind(&u.org)
    .bind(team)
    .bind(day)
    .bind(revision)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(missing)?;
    if withdraw {
        if removed {
            return Err(conflict("handover_withdrawn", "Cette version a déjà été retirée."));
        }
        sqlx::query(r#"UPDATE "ShiftHandoverRevision" r SET "withdrawnAt"=now(),"withdrawnById"=$1 FROM "ShiftHandover" h
          WHERE h.id=r."handoverId" AND r.id=$2 AND h."organizationId"=$3 AND h."teamId"=$4 AND r."withdrawnAt" IS NULL"#)
          .bind(&u.id).bind(revision).bind(&u.org).bind(team).execute(&mut *tx).await?;
        audit(
            tx,
            &u.org,
            Some(&u.id),
            "shift_handover.withdrawn",
            "ShiftHandover",
            &id,
            json!({"teamId":team,"revisionId":revision,"version":version}),
        )
        .await?;
    } else {
        if removed {
            return Err(missing());
        }
        let content: Content = serde_json::from_value(raw).map_err(|_| Problem::internal())?;
        if digest(&content)? != f.get("digest") {
            return Err(conflict("unread_handover", "Relisez cette version avant de confirmer sa lecture."));
        }
        let n = sqlx::query(
            r#"INSERT INTO "ShiftHandoverRead"("revisionId","userId") VALUES ($1,$2) ON CONFLICT DO NOTHING"#,
        )
        .bind(revision)
        .bind(&u.id)
        .execute(&mut *tx)
        .await?
        .rows_affected();
        if n > 0 {
            audit(
                tx,
                &u.org,
                Some(&u.id),
                "shift_handover.read",
                "ShiftHandover",
                &id,
                json!({"revisionId":revision,"version":version}),
            )
            .await?;
        }
    }
    Ok(id)
}
pub(in crate::web) async fn save(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Form(f): Form<Fields>,
) -> Result<Response> {
    let u = User::require(u)?;
    store::serializable(&app.config.pool, &(u, f), |tx, (u, f)| {
        Box::pin(async move {
            let team = f.text("teamId", 128, true)?;
            let day = f.text("workDate", 10, true)?;
            validate_handover_date(day).map_err(domain)?;
            let id = match f.get("action") {
                "save" => write(tx, u, f, team, day).await?,
                "publish" => publish(tx, u, f, team, day).await?,
                "acknowledge" | "withdraw" => revision(tx, u, f, team, day).await?,
                _ => return Err(invalid("invalid_action", "Opération de relève inconnue.")),
            };
            Ok(Redirect::to(&format!("{}#releve-{id}", url(team, day))).into_response())
        })
    })
    .await
}
