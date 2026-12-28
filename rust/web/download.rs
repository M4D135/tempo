//! Exports à périmètre contrôlé. Les lignes et leur trace d’audit partagent une transaction.
use super::*;
use crate::{
    exports,
    interchange::{self as csv, CSV_EXPORT_MAX_ROWS},
};
use axum::extract::RawQuery;
use chrono::{NaiveDateTime, SecondsFormat, Utc};
use sqlx::{PgConnection, Row};

struct File {
    filename: String,
    data: String,
    audit: &'static str,
    details: Value,
}
fn csv_rows(headers: &[&str], rows: Vec<Vec<String>>) -> String {
    csv::build_csv(headers, &rows.into_iter().map(|r| r.into_iter().map(Some).collect()).collect::<Vec<_>>())
}
fn utc(time: NaiveDateTime) -> String {
    time.and_utc().to_rfc3339_opts(SecondsFormat::Millis, true)
}
fn param(query: &str, key: &str) -> Option<String> {
    url::form_urlencoded::parse(query.as_bytes()).find(|(k, _)| k == key).map(|(_, v)| v.into_owned())
}
fn french(n: f64) -> String {
    let mut s = n.abs().to_string().replace('.', ",");
    let mut i = s.find(',').unwrap_or(s.len());
    while i > 3 {
        i -= 3;
        s.insert(i, '\u{202f}');
    }
    if n < 0. {
        s.insert(0, '-');
    }
    s
}
fn too_many(msg: &str) -> Problem {
    Problem(StatusCode::PAYLOAD_TOO_LARGE, "Export trop volumineux", msg.into(), Some("export_too_large"))
}
fn invalid() -> Problem {
    Problem(
        StatusCode::BAD_REQUEST,
        "Export invalide",
        "Vérifiez le format, le périmètre et les dates de début et de fin.".into(),
        Some("export_query_invalid"),
    )
}
pub(super) async fn download(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    path: MatchedPath,
    RawQuery(q): RawQuery,
) -> Result<Response> {
    let u = User::require(u)?;
    let q = q.unwrap_or_default();
    let mut tx = app.config.pool.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ").execute(&mut *tx).await?;
    let perms = acl::effective(&mut tx, &u).await?;
    let kind = path.as_str().rsplit('/').next().ok_or_else(Problem::internal)?;
    if kind == "audit" && !perms.contains("audit.view") {
        return Err(Problem::denied("Accès refusé — permission « audit.view » requise."));
    }
    if matches!(kind, "soldes" | "provision") && !perms.contains("export.all") {
        return Err(Problem::denied("Accès refusé — permission « export.all » requise."));
    }
    if !matches!(kind, "audit" | "pointage" | "attendance-statement") {
        store::require_personal(&mut tx, &u, "exports").await?;
    }
    let file = match kind {
        "pointage" | "attendance-statement" => {
            attendance(&mut tx, &u, &q, kind == "attendance-statement").await.map_err(|e| {
                if e.0 == StatusCode::BAD_REQUEST {
                    Problem(e.0, "Export invalide", e.2, Some("export_query_invalid"))
                } else {
                    e
                }
            })?
        }
        "demandes" => requests(&mut tx, &u, &q, perms.contains("export.all")).await?,
        "audit" => audit(&mut tx, &u, &q).await?,
        "soldes" => balances(&mut tx, &u).await?,
        "provision" => provision(&mut tx, &u, &q).await?,
        _ => return Err(Problem::internal()),
    };
    notify::audit(&mut tx, &u.org, Some(&u.id), file.audit, "export", "", file.details).await?;
    tx.commit().await?;
    Ok((
        [
            (header::CONTENT_TYPE, "text/csv; charset=utf-8".to_owned()),
            (header::CONTENT_DISPOSITION, format!("attachment; filename=\"{}\"", file.filename)),
            (header::CACHE_CONTROL, "no-store".into()),
        ],
        file.data,
    )
        .into_response())
}
async fn requests(tx: &mut PgConnection, u: &User, q: &str, can_export: bool) -> Result<File> {
    let scope = param(q, "scope").unwrap_or_else(|| "me".into());
    let format = param(q, "format").unwrap_or_else(|| "legacy".into());
    let period = csv::parse_export_period(q, true).ok_or_else(invalid)?;
    if !matches!(scope.as_str(), "org" | "me") || !matches!(format.as_str(), "legacy" | "interop-v1") {
        return Err(invalid());
    }
    let admin = scope == "org";
    if admin && !can_export {
        return Err(Problem::denied("Export global réservé à l’administration."));
    }
    let interop = format == "interop-v1";
    let rows=sqlx::query(r#"SELECT r.id,r."userId",r."startDate",r."endDate",r."startPart"::text,r."endPart"::text,r."chargedQuantity"::float8,r.status::text,r.version,
         r."submittedAt",r."updatedAt",CASE WHEN $6 THEN r."publicComment" END AS comment,
         p.email,p."firstName",p."lastName",p.timezone,l.label,l.code
         FROM "LeaveRequest" r JOIN "User" p ON p.id=r."userId" AND p."organizationId"=$1
         JOIN "LeaveType" l ON l.id=r."leaveTypeId" AND l."organizationId"=$1
         WHERE r."organizationId"=$1 AND ($2 OR r."userId"=$3)
         AND ($4::text IS NULL OR r."startDate"<=$4) AND ($5::text IS NULL OR r."endDate">=$5)
         ORDER BY r."startDate" DESC,r.id LIMIT $7"#)
         .bind(&u.org).bind(admin).bind(&u.id).bind(&period.to).bind(&period.from).bind(!admin&&!interop).bind((CSV_EXPORT_MAX_ROWS+1) as i64).fetch_all(tx).await?;
    if rows.len() > CSV_EXPORT_MAX_ROWS {
        return Err(too_many(
            "Plus de 10 000 demandes correspondent au filtre. Aucun fichier partiel n’a été créé. Réduisez la période puis relancez l’export.",
        ));
    }
    let count = rows.len();
    let mut legacy = vec![];
    let mut inputs = vec![];
    for r in rows {
        let submitted: Option<NaiveDateTime> = r.optional_civil("submittedAt")?;
        let status: String = r.try_get("status")?;
        let days: f64 = r.try_get("chargedQuantity")?;
        let first: String = r.try_get("firstName")?;
        let last: String = r.try_get("lastName")?;
        if interop {
            let part = |k: &str| -> Result<csv::DayPart> {
                serde_json::from_value(Value::String(r.try_get(k)?)).map_err(|_| Problem::internal())
            };
            inputs.push(csv::RequestInterchangeInput {
                id: r.try_get("id")?,
                user_id: r.try_get("userId")?,
                user_email: r.try_get("email")?,
                user_first_name: first,
                user_last_name: last,
                leave_type_code: r.try_get("code")?,
                start_date: r.try_get("startDate")?,
                end_date: r.try_get("endDate")?,
                start_part: part("startPart")?,
                end_part: part("endPart")?,
                charged_days: days,
                status,
                version: i64::from(r.try_get::<i32, _>("version")?),
                submitted_at_utc: submitted.map(utc).unwrap_or_default(),
                updated_at_utc: utc(r.civil("updatedAt")?),
            });
        } else {
            let zone: chrono_tz::Tz = r.try_get::<&str, _>("timezone")?.parse().map_err(|_| Problem::internal())?;
            let label = match status.as_str() {
                "PENDING" => "En pré-validation",
                "APPROVED" => "Pré-validée",
                "REJECTED" => "Non pré-validée",
                "SHORTEN_PENDING" => "SHORTEN_PENDING",
                _ => pages::status(&status),
            };
            legacy.push(vec![
                r.try_get("email")?,
                format!("{first} {last}"),
                r.try_get("label")?,
                r.try_get("startDate")?,
                r.try_get("endDate")?,
                french(days),
                label.into(),
                submitted.map(|t| t.and_utc().with_timezone(&zone).date_naive().to_string()).unwrap_or_default(),
                r.try_get::<Option<String>, _>("comment")?.unwrap_or_default(),
            ]);
        }
    }
    let data = if interop {
        csv::build_requests_interchange_csv(&inputs).map_err(|_| Problem::internal())?
    } else {
        csv_rows(
            &["Email", "Collaborateur", "Type", "Début", "Fin", "Jours décomptés", "État", "Soumise le", "Commentaire"],
            legacy,
        )
    };
    let year = param(q, "annee").filter(|s| !s.is_empty()).map(|y| format!("-{y}")).unwrap_or_default();
    Ok(File {
        filename: format!(
            "tempo-demandes{}{}{year}.csv",
            if admin { "" } else { "-personnelles" },
            if interop { "-interop-v1" } else { "" }
        ),
        data,
        audit: "export.requests",
        details: json!({"scope":scope,"format":format,"count":count,"from":period.from,"to":period.to}),
    })
}

// Le CSV historique reprend l’ordre des clés JSONB (longueur puis octets)
// après lecture par JavaScript. Les clés d’index passent avant les autres.
pub(super) struct AuditDetails<'a>(pub(super) &'a Value);

impl serde::Serialize for AuditDetails<'_> {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> std::result::Result<S::Ok, S::Error> {
        match self.0 {
            Value::Object(object) => {
                let mut entries: Vec<_> = object.iter().collect();
                entries.sort_unstable_by_key(|(key, _)| {
                    let index = key.parse::<u32>().ok().filter(|n| n.to_string() == **key).unwrap_or(u32::MAX);
                    (index, key.len(), key.as_bytes())
                });
                serializer.collect_map(entries.into_iter().map(|(key, value)| (key, AuditDetails(value))))
            }
            Value::Array(values) => serializer.collect_seq(values.iter().map(AuditDetails)),
            Value::Number(number) if number.is_f64() => {
                let value = number.as_f64().expect("nombre JSON fini");
                if value.fract() == 0.0 && value.abs() < 9_007_199_254_740_992.0 {
                    serializer.serialize_i64(value as i64)
                } else {
                    number.serialize(serializer)
                }
            }
            value => value.serialize(serializer),
        }
    }
}

async fn audit(tx: &mut PgConnection, u: &User, q: &str) -> Result<File> {
    let period = csv::parse_export_period(q, false).ok_or_else(|| {
        Problem(
            StatusCode::BAD_REQUEST,
            "Période invalide",
            "Vérifiez les dates de début et de fin.".into(),
            Some("export_query_invalid"),
        )
    })?;
    let rows=sqlx::query(r#"SELECT e."createdAt",coalesce(p.email,e."actorId",'système') AS actor,e.action,e."subjectType",coalesce(e."subjectId",'') AS subject,e.data
       FROM "AuditEvent" e LEFT JOIN "User" p ON p.id=e."actorId" AND p."organizationId"=$1 WHERE e."organizationId"=$1
       AND ($2::text IS NULL OR e."createdAt">=$2::text::date) AND ($3::text IS NULL OR e."createdAt"<$3::text::date + interval '1 day')
       ORDER BY e."createdAt" DESC,e.id LIMIT $4"#)
       .bind(&u.org).bind(&period.from).bind(&period.to).bind((CSV_EXPORT_MAX_ROWS+1)as i64).fetch_all(tx).await?;
    if rows.len() > CSV_EXPORT_MAX_ROWS {
        return Err(too_many(
            "Plus de 10 000 événements correspondent au filtre. Aucun fichier partiel n’a été créé. Réduisez la période du journal puis relancez l’export.",
        ));
    }
    let mut output = vec![];
    for r in rows {
        output.push(vec![
            utc(r.civil("createdAt")?),
            r.try_get("actor")?,
            r.try_get("action")?,
            r.try_get("subjectType")?,
            r.try_get("subject")?,
            serde_json::to_string(&AuditDetails(&r.try_get::<Option<Value>, _>("data")?.unwrap_or_default()))
                .map_err(|_| Problem::internal())?,
        ]);
    }
    let count = output.len();
    Ok(File {
        filename: "tempo-audit.csv".into(),
        audit: "export.audit",
        details: json!({"from":period.from,"to":period.to,"count":count}),
        data: csv_rows(&["Horodatage UTC", "Acteur", "Action", "Objet", "Identifiant", "Détails"], output),
    })
}

async fn balances(tx: &mut PgConnection, u: &User) -> Result<File> {
    let (cfg, _) = calculation::org_period(tx, &u.org).await?;
    let year = cfg.year(Utc::now().with_timezone(&u.zone).date_naive());
    let start = cfg.bounds(year).map_err(|_| Problem::internal())?.0.to_string();
    // À courriel égal, suivre l’ordre configuré des types. Le code départage
    // les types de même rang sans dépendre des identifiants de création.
    let rows=sqlx::query(r#"SELECT a.id,p.email,p."firstName"||' '||p."lastName" AS name,l.label,a."periodEnd",t.type::text,sum(t.quantity)::float8 AS qty
       FROM "LeaveBalanceAccount" a JOIN "User" p ON p.id=a."userId" AND p."organizationId"=$1
       JOIN "LeaveType" l ON l.id=a."leaveTypeId" AND l."organizationId"=$1
       LEFT JOIN "LeaveBalanceTransaction" t ON a.id=t."accountId"
       WHERE p.status='ACTIVE' AND l."requiresBalance" AND a."periodStart"=$2
       GROUP BY a.id,p.id,l.id,t.type ORDER BY lower(p.email),l."sortOrder",l.code,a.id"#)
       .bind(&u.org).bind(&start).fetch_all(tx).await?;
    let mut groups = indexmap::IndexMap::new();
    for row in &rows {
        let id: &str = row.try_get("id")?;
        let (_, entries) = groups.entry(id).or_insert((row, Vec::new()));
        if let Some(kind) = row.try_get::<Option<String>, _>("type")? {
            entries.push(crate::ledger::Entry {
                kind: serde_json::from_value(Value::String(kind)).map_err(|_| Problem::internal())?,
                quantity: row.try_get("qty")?,
            });
        }
    }
    let mut output = vec![];
    for (r, entries) in groups.into_values() {
        let s = crate::ledger::summarize(&entries);
        output.push(vec![
            r.try_get("email")?,
            r.try_get("name")?,
            r.try_get("label")?,
            year.to_string(),
            start.clone(),
            r.try_get("periodEnd")?,
            french(s.entitled),
            french(s.adjusted),
            french(s.reserved),
            french(s.consumed),
            french(s.available),
        ]);
    }
    Ok(File {
        filename: format!("tempo-soldes-{year}.csv"),
        audit: "export.balances",
        details: json!({"count":output.len()}),
        data: csv_rows(
            &[
                "Email",
                "Collaborateur",
                "Type",
                "Exercice (année de début)",
                "Début",
                "Fin",
                "Droits",
                "Ajustements",
                "Réservé",
                "Consommé",
                "Disponible",
            ],
            output,
        ),
    })
}
async fn provision(tx: &mut PgConnection, u: &User, q: &str) -> Result<File> {
    let date = param(q, "asOf")
        .unwrap_or_else(|| Utc::now().with_timezone(&chrono_tz::Europe::Paris).date_naive().to_string());
    if !csv::is_valid_iso_date(&date) {
        return Err(Problem::rule(
            StatusCode::BAD_REQUEST,
            "invalid_as_of",
            "Indiquez la date d’arrêté au format AAAA-MM-JJ.",
        ));
    }
    let rows=sqlx::query(r#"SELECT p.id,p.email,p."firstName",p."lastName",l.id AS leave_id,l.code,l.label,t.type::text,sum(t.quantity)::float8 AS qty
       FROM "LeaveBalanceAccount" a JOIN "User" p ON p.id=a."userId" AND p."organizationId"=$1
       JOIN "LeaveType" l ON l.id=a."leaveTypeId" AND l."organizationId"=$1
       LEFT JOIN "LeaveBalanceTransaction" t ON a.id=t."accountId" AND t."effectiveDate"<=$2 AND t.type NOT IN ('RESERVATION','RESERVATION_RELEASE')
       WHERE p.status='ACTIVE' AND l."requiresBalance" GROUP BY p.id,l.id,t.type"#).bind(&u.org).bind(&date).fetch_all(tx).await?;
    let mut accounts = vec![];
    for row in rows {
        let mut transactions = vec![];
        if let Some(kind) = row.try_get::<Option<String>, _>("type")? {
            transactions.push(exports::ProvisionTransaction {
                kind: serde_json::from_value(Value::String(kind)).map_err(|_| Problem::internal())?,
                quantity: json!(row.try_get::<f64, _>("qty")?),
            });
        }
        accounts.push(exports::ProvisionAccount {
            user: exports::ProvisionUser {
                id: row.try_get("id")?,
                email: row.try_get("email")?,
                first_name: row.try_get("firstName")?,
                last_name: row.try_get("lastName")?,
            },
            leave_type: exports::ExportLeaveTypeId {
                id: row.try_get("leave_id")?,
                code: row.try_get("code")?,
                label: row.try_get("label")?,
            },
            transactions,
        });
    }
    let mut output = exports::provision_rows(&accounts, &date).map_err(|_| Problem::internal())?;
    let count = output.len();
    let sum = |index: usize| -> Result<f64> {
        output.iter().try_fold(0., |acc, r| {
            r.get(index).and_then(|v| v.parse::<f64>().ok()).map(|n| acc + n).ok_or_else(Problem::internal)
        })
    };
    let (entitled, available) = (sum(5)?, sum(9)?);
    output.push(vec![]);
    output.push(vec![
        "TOTAL".into(),
        String::new(),
        String::new(),
        String::new(),
        date.clone(),
        format!("{entitled:.2}"),
        String::new(),
        String::new(),
        String::new(),
        format!("{available:.2}"),
    ]);
    Ok(File {
        filename: format!("tempo-provision-{date}.csv"),
        audit: "export.provision",
        details: json!({"count":count,"asOf":date,"totalEntitled":entitled,"totalAvailable":available}),
        data: csv_rows(
            &[
                "Email",
                "Collaborateur",
                "Code",
                "Type",
                "Date arrêté",
                "Droits acquis",
                "Ajustements",
                "Réservé",
                "Consommé",
                "Provision (disponible)",
            ],
            output,
        ),
    })
}

async fn attendance(tx: &mut PgConnection, u: &User, q: &str, personal: bool) -> Result<File> {
    use timestatement::*;
    let (from, to) = (json!(param(q, "from")), json!(param(q, "to")));
    let mut rows = Vec::new();
    let mut headers = vec![];
    let (filename, details) = if personal {
        let s = get_own_statement(tx, u, &from, &to).await?;
        headers.push("Équipe");
        for item in s.rows {
            let mut cells = vec![item.team];
            cells.extend(statement_day_cells(&item.row));
            rows.push(cells);
        }
        (
            format!("tempo-mon-pointage-{}-{}.csv", s.from, s.to),
            json!({"scope":"self","teamIds":s.team_ids,"from":s.from,"to":s.to,"count":rows.len()}),
        )
    } else {
        let id = param(q, "teamId").unwrap_or_default();
        let s = get_team_statement(tx, u, &id, &from, &to, Utc::now()).await?;
        headers.extend(["Email", "Personne"]);
        for item in s.rows {
            let mut cells = vec![item.email.clone(), item.name.clone()];
            cells.extend(statement_day_cells(&item));
            rows.push(cells);
        }
        (
            format!("tempo-pointage-{}-{}.csv", s.from, s.to),
            json!({"teamId":s.team_id,"from":s.from,"to":s.to,"count":rows.len()}),
        )
    };
    if rows.len() > CSV_EXPORT_MAX_ROWS {
        return Err(too_many(
            "Plus de 10 000 journées correspondent à cette période. Aucun fichier partiel n’a été créé. Réduisez la période puis relancez l’export.",
        ));
    }
    headers.extend(STATEMENT_DAY_HEADERS);
    Ok(File { filename, data: csv_rows(&headers, rows), audit: "export.attendance", details })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn audit_csv_preserves_nested_data_and_jsonb_order() {
        let data = json!({"count":2.0,"to":null,"from":"a : b","events":[{"adminOverride":false,"comment":"1.0"},{"chargedDays":1.5,"approvers":[1.0]}]});
        let text = serde_json::to_string(&AuditDetails(&data)).unwrap();
        assert_eq!(
            text,
            r#"{"to":null,"from":"a : b","count":2,"events":[{"comment":"1.0","adminOverride":false},{"approvers":[1],"chargedDays":1.5}]}"#
        );
        let indexed = json!({"0":false,"10":true,"001":null,"x":[],"2":-0.0});
        assert_eq!(
            serde_json::to_string(&AuditDetails(&indexed)).unwrap(),
            r#"{"0":false,"2":0,"10":true,"x":[],"001":null}"#
        );
    }
}
