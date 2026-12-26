use super::*;
use crate::{ledger::Kind, state::Action};
use accounts::{Ledger, Post, PostOptions};

pub(super) async fn fund(tx: &mut PgConnection, s: &Sample) -> Result<()> {
    let mut ledger = Ledger::new(s.org.clone());
    let current = s.today.year();
    for (&name, person) in &s.users {
        if name == "auditor" {
            continue;
        }
        for year in [current, current + 1] {
            let first = format!("{year}-01-01");
            for (code, q) in tenant::initial_balances() {
                let account = ledger.ensure_account(tx, person, &s.types[code], year).await?;
                let mut entries = vec![];
                if q > 0 {
                    entries.push((Kind::Allocation, f64::from(q), first.clone(), format!("Allocation annuelle {year}")))
                }
                if year == current && name == "employee" && code == "RECUP" {
                    entries.push((Kind::Allocation, 2., s.today.to_string(), "Astreinte du 14 juillet".into()));
                }
                if year == current && name == "theo" && code == "CP" {
                    entries.push((Kind::Carryover, 3., first.clone(), format!("Report {}", year - 1)));
                }
                for (kind, quantity, date, reason) in entries {
                    ledger
                        .post_transaction(
                            tx,
                            Post {
                                account_id: &account,
                                request_id: None,
                                adjustment_request_id: None,
                                source_key: None,
                                kind,
                                quantity,
                                effective_date: &date,
                                reason: Some(&reason),
                                created_by_id: Some(&s.users["admin"]),
                            },
                            PostOptions::default(),
                        )
                        .await?;
                }
            }
        }
    }
    ledger.settle_closed_accounts(tx).await
}

fn monday(s: &Sample, offset: u64, work: u64) -> Result<NaiveDate> {
    let day = s.today + Days::new(offset);
    let first = day + Days::new((8 - u64::from(day.weekday().number_from_monday())) % 7);
    (0..365)
        .step_by(7)
        .map(|d| first + Days::new(d))
        .find(|start| (0..work).all(|d| !s.holidays.contains(&(*start + Days::new(d)).to_string())))
        .ok_or_else(invalid)
}

pub(super) async fn requests(tx: &mut PgConnection, s: &Sample) -> Result<()> {
    let manager = actor(tx, &s.org, &s.users["manager"]).await?;
    let holiday = monday(s, 33, 5)?;
    let mut short = monday(s, 12, 2)?;
    // Un enchaînement de lundis fériés peut repousser le pont jusqu'aux vacances.
    if short == holiday {
        short = monday(s, (holiday - s.today).num_days() as u64 + 7, 2)?
    }
    let mut draft = monday(s, 60, 1)?;
    if draft <= holiday + Days::new(4) || draft <= short + Days::new(1) {
        draft = monday(s, ((holiday.max(short) - s.today).num_days() + 7) as u64, 1)?;
    }
    for (name, code, start, duration, comment, decision) in [
        ("employee", "CP", holiday, 5, Some("Vacances en famille."), Some(Action::Approve)),
        ("employee", "RTT", short, 2, Some("Pont personnel."), None),
        ("nino", "CP", s.today + Days::new(21), 4, Some("Long week-end prolongé."), None),
        ("awa", "RTT", monday(s, 5, 1)?, 1, Some("Rendez-vous administratif."), Some(Action::Approve)),
        ("theo", "CP", monday(s, 8, 5)?, 5, Some("Semaine de randonnée."), Some(Action::Reject)),
        ("ines", "CP", monday(s, 15, 3)?, 3, Some("Déménagement."), Some(Action::Approve)),
        ("employee", "CP", draft, 10, None, None),
    ] {
        let user = actor(tx, &s.org, &s.users[name]).await?;
        let part = if name == "awa" { "AFTERNOON" } else { "FULL" };
        let mut data = json!({"leaveTypeId":s.types[code],"startDate":start,"endDate":start+Days::new(duration-1),
            "startPart":part,"endPart":part,"publicComment":comment});
        if name == "employee" && start == holiday {
            data["backupUserId"] = json!(s.users["nino"]);
            data["handoverNote"] = json!("Nino reprend l’astreinte Kubernetes. Tickets urgents réassignés.");
        }
        let request = drafts::create(tx, &user, &serde_json::from_value(data).map_err(|_| invalid())?).await?;
        if comment.is_none() {
            continue;
        }
        let outcome = submission::submit(tx, &user, &request, None).await?;
        if let Some(action) = decision {
            let note = match name {
                "employee" => Some("Bon repos !"),
                "theo" => Some(
                    "Deux membres de l’équipe sont déjà absents cette semaine-là — peux-tu décaler d’une semaine ?",
                ),
                _ => None,
            };
            adjudicate::decide(tx, &manager, &request, outcome.version, action, note).await?;
            if name == "ines" {
                revoke::request(tx, &user, &request).await?;
            }
        }
    }
    history(tx, s).await
}

async fn history(tx: &mut PgConnection, s: &Sample) -> Result<()> {
    let mut ledger = Ledger::new(s.org.clone());
    for (name, code, ago, span, qty, boss) in [
        ("employee", "CP", 75, 7, 5., "manager"),
        ("employee", "RTT", 30, 1, 1., "manager"),
        ("manager", "CP", 50, 5, 3., "admin"),
        ("bruno", "CP", 40, 5, 3., "manager2"),
        ("jade", "RTT", 12, 2, 2., "manager2"),
        ("omar", "CP", 20, 5, 3., "manager"),
    ] {
        let start = s.today - Days::new(ago);
        let date = start.to_string();
        let owner = &s.users[name];
        let by = &s.users[boss];
        let lt = &s.types[code];
        let request = id();
        let submitted = (start - Days::new(20)).and_hms_opt(9, 0, 0).ok_or_else(invalid)?;
        let decided = (start - Days::new(18)).and_hms_opt(9, 0, 0).ok_or_else(invalid)?;
        sqlx::query(r#"INSERT INTO "LeaveRequest"(id,"organizationId","userId","leaveTypeId","startDate","endDate","chargedQuantity",status,"submittedAt","decidedAt",version,"updatedAt")
            VALUES($1,$2,$3,$4,$5,$6,$7::float8,'APPROVED',$8,$9,2,now())"#).bind(&request).bind(&s.org).bind(owner).bind(lt)
            .bind(&date).bind((start+Days::new(span-1)).to_string()).bind(qty).bind(PgCivil(submitted)).bind(PgCivil(decided)).execute(&mut *tx).await?;
        if start.year() == s.today.year() {
            let account = ledger.ensure_account(tx, owner, lt, start.year()).await?;
            ledger
                .post_transaction(
                    tx,
                    Post {
                        account_id: &account,
                        request_id: Some(&request),
                        adjustment_request_id: None,
                        source_key: None,
                        kind: Kind::Consumption,
                        quantity: -qty,
                        effective_date: &date,
                        reason: None,
                        created_by_id: Some(by),
                    },
                    PostOptions::default(),
                )
                .await?;
        }
        sqlx::query(r#"INSERT INTO "ApprovalStep"(id,"leaveRequestId",sequence,"approverUserId",status,"actedById","actedAt","requestVersion")
            VALUES($1,$2,1,$3,'APPROVED',$3,$4,1)"#).bind(id()).bind(&request).bind(by).bind(PgCivil(decided)).execute(&mut *tx).await?;
        sqlx::query(
            r#"INSERT INTO "LeaveRequestEvent"(id,"requestId",type,"actorId","createdAt")
            VALUES($1,$2,'submitted',$3,$4),($5,$2,'approved',$6,$7)"#,
        )
        .bind(id())
        .bind(&request)
        .bind(owner)
        .bind(PgCivil(submitted))
        .bind(id())
        .bind(by)
        .bind(PgCivil(decided))
        .execute(&mut *tx)
        .await?;
    }
    ledger.settle_closed_accounts(tx).await
}
