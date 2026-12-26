//! Jeu de démonstration NovaTech, sur une base de développement vierge.
//! La configuration, les comptes et les demandes sont créés dans une seule transaction.
use super::*;
use crate::{
    school::{self, SchoolHolidayZone},
    tenant,
};
use chrono::{Datelike, Days, NaiveDate};
use std::collections::{BTreeSet, HashMap};
mod catalog;
mod leaves;

fn id() -> String {
    Uuid::new_v4().simple().to_string()
}
pub(super) async fn run(c: &Config) -> Result<Value> {
    if c.environment != "dev" || c.authority != Authority::Local {
        return Err(invalid());
    }
    confirm_target(c, "").await?;
    if env("TEMPO_DEV_SEED_FORCE") != "1"
        && sqlx::query_scalar::<_, bool>(r#"SELECT EXISTS(SELECT FROM "Organization")"#).fetch_one(&c.pool).await?
    {
        return Ok(json!({"created":false,"existing":true}));
    }
    let pw = std::env::var("DEV_SEED_PASSWORD").map_err(|_| invalid())?;
    if !(10..=128).contains(&pw.encode_utf16().count()) {
        return Err(invalid());
    }
    let proof = identity::hash(pw).await?;
    let today = Utc::now().with_timezone(&chrono_tz::Europe::Paris).date_naive();
    store::serializable(&c.pool, &(proof, today), |tx, (proof, date)| Box::pin(initialize(tx, proof, *date))).await
}

struct Sample {
    org: String,
    today: NaiveDate,
    users: HashMap<&'static str, String>,
    teams: Vec<String>,
    types: HashMap<String, String>,
    holidays: BTreeSet<String>,
}
pub(super) async fn initialize(tx: &mut PgConnection, proof: &str, today: NaiveDate) -> Result<Value> {
    sqlx::query("SELECT pg_advisory_xact_lock(hashtext('tempo:initial-production'))").execute(&mut *tx).await?;
    checks::empty(tx).await?;
    let org = id();
    sqlx::query(r#"INSERT INTO "Organization"(id,slug,name,locale,timezone,"dailyMessagesEnabled","schoolHolidaysZone",settings,"updatedAt")
              VALUES($1,'novatech','NovaTech','fr-FR','Europe/Paris',$2,'B',$3,now())"#).bind(&org)
              .bind(tenant::DEFAULT_DAILY_MESSAGES_ENABLED).bind(json!({"productName":"Tempo","signature":"Les congés, sans le tableur."})).execute(&mut *tx).await?;
    let (paris, full) = onboarding::initialize_tenant_configuration(tx, &org, today.year()).await?;
    onboarding::initialize_roles(tx, &org, None).await?;
    catalog::calendar(tx, &org, &paris, today.year()).await?;
    let types = sqlx::query_as::<_, (String, String)>(r#"SELECT code,id FROM "LeaveType" WHERE "organizationId"=$1"#)
        .bind(&org)
        .fetch_all(&mut *tx)
        .await?
        .into_iter()
        .collect();
    let holidays=sqlx::query_scalar::<_,String>(r#"SELECT h.date FROM "Holiday" h JOIN "HolidayCalendar" c ON h."holidayCalendarId"=c.id WHERE c."organizationId"=$1"#)
        .bind(&org).fetch_all(&mut *tx).await?.into_iter().collect();
    let mut sample = Sample { org, today, types, users: HashMap::new(), teams: vec![], holidays };
    catalog::staff(tx, &mut sample, &paris, &full, proof).await?;
    catalog::qualifications(tx, &sample).await?;
    leaves::fund(tx, &sample).await?;
    leaves::requests(tx, &sample).await?;
    sqlx::query(r#"INSERT INTO "AccountRequest"(id,"organizationId",email,"firstName","lastName",message)
        VALUES($1,$2,'paul.girard@novatech.example','Paul','Girard','Nouveau développeur dans l’équipe Data à partir du mois prochain.')"#)
        .bind(id()).bind(&sample.org).execute(tx).await?;
    Ok(json!({"created":true,"teams":sample.teams.len(),"users":sample.users.len(),"year":today.year()}))
}

#[tokio::test]
#[ignore = "Base locale de test migrée et vide"]
async fn novatech_demonstrates_real_workflows_without_implicit_purge() {
    let c = Config::load().expect("test");
    let target = c.reset.target.as_ref().expect("test");
    assert!(target.host == "127.0.0.1" && target.database_name.ends_with("_test") && c.environment == "dev");
    let mut tx = c.pool.begin().await.unwrap();
    let today = Utc::now().with_timezone(&chrono_tz::Europe::Paris).date_naive();
    let proof = bcrypt::hash(id(), 4).unwrap();
    let report = initialize(&mut tx, &proof, today).await.unwrap_or_else(|e| panic!("initialisation {:?}", e.3));
    assert_eq!(report["users"], 13);
    assert_eq!(report["teams"], 4);
    let counts=sqlx::query_as::<_,(i64,i64,i64,i64,i64,i64,i64,i64,i64,i64)>(r#"SELECT
        (SELECT count(*) FROM "LeaveBalanceAccount"),(SELECT count(*) FROM "Holiday"),(SELECT count(*) FROM "UserSkill"),
        (SELECT count(*) FROM "UserAclRole"),(SELECT count(*) FROM "AccountRequest"),(SELECT count(*) FROM "LeaveRequest" WHERE status='PENDING'),
        (SELECT count(*) FROM "LeaveRequest" WHERE status='APPROVED'),(SELECT count(*) FROM "LeaveRequest" WHERE status='DRAFT'),
        (SELECT count(*) FROM "LeaveRequest" WHERE status='REJECTED'),(SELECT count(*) FROM "LeaveRequest" WHERE status='CANCELLATION_PENDING')"#)
        .fetch_one(&mut *tx).await.unwrap();
    assert_eq!(counts, (72, 33, 7, 13, 1, 2, 8, 1, 1, 1));
    let balance=sqlx::query_as::<_,(f64,f64)>(r#"SELECT sum(quantity) FILTER(WHERE type='RESERVATION')::float8,
          sum(quantity) FILTER(WHERE type='CONSUMPTION')::float8 FROM "LeaveBalanceTransaction" x JOIN "LeaveRequest" r ON r.id=x."requestId"
          WHERE r.status IN ('PENDING','APPROVED') AND r."startDate">=$1"#).bind(today.to_string()).fetch_one(&mut *tx).await.unwrap();
    assert!(balance.0 <= -2. && balance.1 <= -5.5);
    let checks = super::benchmark::inspect(&mut tx).await.unwrap_or_else(|e| panic!("contrôle {:?}", e.3));
    assert_eq!(checks["ok"], true, "{}", checks["checks"]);
    assert!(initialize(&mut tx, &proof, today).await.is_err());
    tx.rollback().await.unwrap();
}
