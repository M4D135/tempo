use super::*;
use crate::state::{Action, Status};
fn id() -> String {
    Uuid::new_v4().simple().to_string()
}
pub(super) async fn apply(
    tx: &mut PgConnection,
    u: &User,
    b: &Batch,
    built: &Built,
    authority: Authority,
    credentials: &BTreeMap<String, Credential>,
) -> Result<()> {
    let plan = &built.plan;
    let t = &plan.totals;
    if t.created == 0 && t.requests == 0 && built.colors.is_empty() {
        return Ok(());
    }
    let mut users = BTreeMap::new();
    for p in &plan.people {
        let user = match &p.decision {
            PersonDecision::Existing { user_id } => user_id.clone(),
            PersonDecision::New { email } => {
                let account = NewAccount {
                    email,
                    first: &p.name,
                    roles: vec!["EMPLOYEE".into()],
                    team: b.team.as_deref(),
                    ..Default::default()
                };
                account.create(tx, &u.org, authority, credentials.get(email).ok_or_else(changed)?).await?
            }
            _ => continue,
        };
        if let Some((_, color)) = built.colors.get(&p.key) {
            let updated = sqlx::query(
                r#"UPDATE "User" SET "avatarColor"=$1,"updatedAt"=now()
                WHERE id=$2 AND "organizationId"=$3 AND status='ACTIVE' AND "deletedAt" IS NULL
                AND (NOT "isSuperAdmin" OR id=$4)"#,
            )
            .bind(color)
            .bind(&user)
            .bind(&u.org)
            .bind(&u.id)
            .execute(&mut *tx)
            .await?;
            if updated.rows_affected() != 1 {
                return Err(changed());
            }
        }
        users.insert(&p.key, user);
    }
    let job = id();
    sqlx::query(r#"INSERT INTO "ImportJob"(id,"organizationId",type,filename,"fileHash",status,"totalRows","validRows","warningRows","invalidRows","createdById","completedAt")
            VALUES($1,$2,'absences',$3,$4,'APPLIED',$5,$6,$7,$8,$9,now())"#)
         .bind(&job).bind(&u.org).bind(&b.file).bind(&b.digest).bind(t.people as i32)
         .bind(t.requests as i32).bind(plan.issue_count as i32).bind(t.skipped as i32).bind(&u.id).execute(&mut *tx).await?;
    for issue in plan.issues.iter().take(500) {
        sqlx::query(r#"INSERT INTO "ImportRowIssue"(id,"importJobId","rowNumber",severity,code,message) VALUES($1,$2,$3,'warning',$4,$5)"#)
            .bind(id()).bind(&job).bind(issue.row as i32).bind(&issue.code).bind(issue.message.chars().take(500).collect::<String>()).execute(&mut *tx).await?;
    }
    let status =
        Status::Draft.next(Action::Submit).and_then(|s| s.next(Action::Approve)).ok_or_else(Problem::internal)?;
    let mut policies = BTreeMap::new();
    for r in &plan.requests {
        let uid = users.get(&r.person_key).ok_or_else(Problem::internal)?;
        let key = (&r.leave_type_id, &r.start_date);
        let policy = match policies.entry(key) {
            std::collections::btree_map::Entry::Occupied(e) => e.into_mut(),
            std::collections::btree_map::Entry::Vacant(e) => {
                e.insert(calculation::policy(tx, &u.org, key.0, date(key.1)?).await?.map(|p| p.id))
            }
        };
        let request = id();
        let days = r.halves as f64 / 2.;
        let n=sqlx::query(r#"INSERT INTO "LeaveRequest"(id,"organizationId","userId","leaveTypeId","policyId","startDate","endDate","startPart","endPart","chargedQuantity",status,"submittedAt","decidedAt","updatedAt","publicComment")
            SELECT $1,$2,$3,$4,$5,$6,$7,$8::text::"DayPart",$9::text::"DayPart",$10::float8::numeric,$11::text::"LeaveRequestStatus",now(),now(),now(),'Repris du planning Excel'
            FROM "User" a JOIN "LeaveType" l ON l.id=$4 AND l."organizationId"=$2 AND l.active WHERE a.id=$3 AND a."organizationId"=$2 AND a.status='ACTIVE' AND a."deletedAt" IS NULL"#)
          .bind(&request).bind(&u.org).bind(uid).bind(&r.leave_type_id).bind(policy.as_deref()).bind(&r.start_date).bind(&r.end_date)
          .bind(r.start_part.as_str()).bind(r.end_part.as_str()).bind(days).bind(json!(status).as_str()).execute(&mut *tx).await?.rows_affected();
        if n != 1 {
            return Err(changed());
        }
        let code = built.choices.types.iter().find(|t| t.0 == r.leave_type_id).map(|t| &t.1);
        drafts::event(
            tx,
            u,
            &request,
            "imported_from_planning",
            &json!({"importJobId":job,"leaveTypeCode":code,"chargedDays":days,"debitsBalance":false}),
        )
        .await?;
    }
    notify::audit(tx,&u.org,Some(&u.id),"planning.import_apply","import_job",&job,json!({"filename":b.file,"fileHash":b.digest,"sheet":b.sheet.chars().take(100).collect::<String>(),
        "from":b.mapping.from,"to":b.mapping.to,"accounts":t.created,"colors":built.colors.len(),"requests":t.requests,"days":t.halves as f64/2.0,"alreadyInTempo":t.already_in_tempo,"skippedPeople":t.skipped,"issues":plan.issue_count})).await
}
