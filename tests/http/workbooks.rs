use super::*;
use axum::{
    body::{Body, to_bytes},
    http::Request,
};
use rust_xlsxwriter::Workbook;
use tower::ServiceExt;
async fn upload(app: &Router, path: &str, cookie: &str, name: &str, data: &[u8], fields: &[(&str, &str)]) -> Reply {
    let mut body = vec![];
    for (k, v) in fields {
        body.extend(format!("--tempo\r\nContent-Disposition: form-data; name=\"{k}\"\r\n\r\n{v}\r\n").bytes())
    }
    body.extend(format!("--tempo\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{name}\"\r\nContent-Type: application/vnd.openxmlformats-officedocument.spreadsheetml.sheet\r\n\r\n").bytes());
    body.extend(data);
    body.extend(b"\r\n--tempo--\r\n");
    let req = Request::builder()
        .uri(path)
        .method("POST")
        .header("host", "localhost:3000")
        .header("origin", "http://localhost:3000")
        .header("cookie", cookie)
        .header("content-type", "multipart/form-data; boundary=tempo")
        .body(Body::from(body))
        .unwrap();
    let (meta, body) = app.clone().oneshot(req).await.unwrap().into_parts();
    assert_eq!(meta.headers[header::CACHE_CONTROL], "no-store");
    let bytes = to_bytes(body, 8 * 1024 * 1024).await.unwrap();
    Reply { status: meta.status.as_u16(), headers: meta.headers, body: String::from_utf8(bytes.to_vec()).unwrap() }
}
fn table(data: &[&[&str]]) -> Vec<u8> {
    let mut book = Workbook::new();
    let s = book.add_worksheet();
    s.set_name("Planning").unwrap();
    for (y, row) in data.iter().enumerate() {
        for (x, c) in row.iter().enumerate() {
            s.write_string(y as u32, x as u16, *c).unwrap();
        }
    }
    book.save_to_buffer().unwrap()
}
#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn comparison_validates_upload_limits_and_only_audits_totals() {
    let t = LeaveCase::new().await;
    t.promote().await;
    let other = LeaveCase::new().await;
    let path = "/admin/rapprochement-excel";
    let c = &t.manager_cookie;
    assert_eq!(get(&t.app, "/rapprochement-excel", c).await.headers[header::LOCATION], path);
    assert_eq!(get(&t.app, path, &t.cookie).await.status, 403);
    let ready = get(&t.app, path, c).await;
    assert_eq!(ready.status, 200);
    assert!(ready.body.contains("2 Mo maximum") && ready.body.contains(r#"id="excel-confirm" required"#));
    let bytes = table(&[&["Personne", "2031-02-03"], &[&t.owner, "CP"], &[&other.owner, "CP"]]);
    let inspect = [("action", "inspect")];
    let vars = [
        ("action", "compare"),
        ("format", "grid"),
        ("sheet", "1"),
        ("headerRow", "1"),
        ("from", "2031-02-03"),
        ("to", "2031-02-03"),
        ("absenceMarkers", "CP"),
    ];
    let count = || {
        sqlx::query_scalar::<_, i64>(
            r#"SELECT count(*) FROM "AuditEvent" WHERE "organizationId"=$1 AND action='excel.compare'"#,
        )
        .bind(&t.org)
        .fetch_one(&t.db)
    };
    assert_eq!(upload(&t.app, path, &t.cookie, "a.xlsx", &bytes, &inspect).await.status, 403);
    assert_eq!(upload(&t.app, path, c, "a.xlsm", &bytes, &inspect).await.status, 422);
    let r = upload(&t.app, path, c, "a.xlsx", &bytes, &inspect).await;
    assert_eq!(r.status, 200);
    assert!(r.body.contains("Planning") && r.body.contains("3 lignes"));
    assert_eq!(count().await.unwrap(), 0);
    let r = upload(&t.app, path, c, "a.xlsx", &bytes, &vars).await;
    assert_eq!(r.status, 200);
    assert!(
        r.body.contains("2 dans Excel uniquement")
            && r.body.contains("Personne non reconnue")
            && r.body.contains("ecarts-excel-tempo-2031-02-03")
            && !r.body.contains("<script>test")
    );
    assert_eq!(count().await.unwrap(), 1);
    let data: Value =
        sqlx::query_scalar(r#"SELECT data FROM "AuditEvent" WHERE "organizationId"=$1 AND action='excel.compare'"#)
            .bind(&t.org)
            .fetch_one(&t.db)
            .await
            .unwrap();
    assert_eq!(data["people"], 1);
    assert_eq!(data["issues"], 1);
    assert_eq!(data["differences"], 2);
    assert!(!data.to_string().contains(&t.owner) && !data.to_string().contains(&other.owner));
    for _ in 0..9 {
        assert_eq!(upload(&t.app, path, c, "a.xlsx", &bytes, &inspect).await.status, 200)
    }
    assert_eq!(upload(&t.app, path, c, "a.xlsx", &bytes, &inspect).await.status, 429);
}
#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn user_import_is_scoped_atomic_and_manager_order_independent() {
    let t = LeaveCase::new().await;
    t.promote().await;
    let path = "/admin/import-utilisateurs";
    let c = &t.manager_cookie;
    let preview = [("action", "preview")];
    let emp = format!("{}@example.test", id());
    let lead = format!("{}@example.test", id());
    let x = table(&[
        &["Salariés"],
        &["Courriel", "Prénom", "Nom", "Équipe", "Rôle", "Responsable"],
        &[&emp, "A", "B", "EXPLOITATIÔN", "EMPLOYEE", &lead],
        &[&lead, "C", "D", "Inconnue", "responsable", &lead],
    ]);
    let page = get(&t.app, path, c).await;
    assert_eq!(page.status, 200);
    for column in ["email", "prénom", "nom", "équipe", "manager", "rôle"] {
        assert!(page.body.contains(&format!("<strong>{column}</strong>")), "{column}");
    }
    assert_eq!(upload(&t.app, path, &t.cookie, "test.xlsx", &x, &preview).await.status, 403);
    let r = upload(&t.app, path, c, "test.xlsx", &x, &preview).await;
    assert_eq!(r.status, 200);
    assert!(r.body.contains("1 équipe(s) inconnue(s)"));
    let digest = hidden(&r, "fileHash");
    let confirm = [("action", "apply"), ("fileHash", digest)];
    let bad = format!("email;prénom;nom\n{};A;B\nxx;A;B", &emp);
    let b = upload(&t.app, path, c, "test.csv", bad.as_bytes(), &preview).await;
    assert!(b.body.contains("Email invalide") && !b.body.contains("name=\"fileHash\""));
    assert_eq!(upload(&t.app, path, c, "test.csv", bad.as_bytes(), &confirm).await.status, 422);
    let count = || {
        sqlx::query_scalar::<_, i64>(r#"SELECT count(*) FROM "ImportJob" WHERE "organizationId"=$1"#)
            .bind(&t.org)
            .fetch_one(&t.db)
    };
    assert_eq!(count().await.unwrap(), 0);
    let r = upload(&t.app, path, c, "test.xlsx", &x, &confirm).await;
    assert_eq!(r.status, 200);
    assert!(r.body.contains("2 compte(s) créé(s)") && r.body.matches("<code>").count() == 2);
    let correct: bool = sqlx::query_scalar(
        r#"SELECT EXISTS(SELECT FROM "User" e JOIN "User" m ON e."managerId"=m.id
        WHERE e.email=$1 AND m.email=$2 AND e."organizationId"=$3 AND m."organizationId"=$3 AND m.role='MANAGER'
        AND e."primaryTeamId"=$3 AND m."primaryTeamId" IS NULL AND m."managerId" IS NULL
        AND m."mustChangePassword" AND e."mustChangePassword")"#,
    )
    .bind(&emp)
    .bind(&lead)
    .bind(&t.org)
    .fetch_one(&t.db)
    .await
    .unwrap();
    assert!(correct);
    let r = upload(&t.app, path, c, "test.xlsx", &x, &confirm).await;
    assert!(r.body.contains("déjà été importé") && !r.body.contains("<code>"));
    assert_eq!(count().await.unwrap(), 1);
}
#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn planning_import_checks_snapshot_and_never_charges_a_balance() {
    let t = LeaveCase::new().await;
    t.promote().await;
    t.fund().await;
    let before = t.balance().await;
    let path = "/admin/import-planning";
    let c = &t.manager_cookie;
    let newcomer = format!("Nouvelle {}", id());
    let x = table(&[
        &["Février 2031", "1", "", "2", "", "3", "", "4", ""],
        &[&t.owner, "CP", "", "", "", "CP", "", "", ""],
        &[&newcomer, "", "", "", "", "", "", "CP", "CP"],
    ]);
    let action = [("action", "inspect")];
    assert_eq!(get(&t.app, path, c).await.status, 200);
    assert_eq!(upload(&t.app, path, &t.cookie, "test.xlsx", &x, &action).await.status, 403);
    let r = upload(&t.app, path, c, "test.xlsx", &x, &action).await;
    let digest = hidden(&r, "fileHash");
    let mut fields = vec![
        ("action", "preview"),
        ("fileHash", digest),
        ("sheet", "0"),
        ("from", "2031-02-01"),
        ("to", "2031-02-28"),
        ("createMissing", "1"),
        ("teamId", t.org.as_str()),
        ("defaultLeaveTypeId", t.org.as_str()),
        ("code0", t.org.as_str()),
    ];
    let r = upload(&t.app, path, c, "test.xlsx", &x, &fields).await;
    let fingerprint = hidden(&r, "fingerprint");
    assert!(r.body.contains("2 absence(s) à enregistrer, soit 1.5") && r.body.contains("1 compte(s) à créer"));
    fields[0].1 = "apply";
    fields.push(("fingerprint", fingerprint));
    let mut changed = fields.clone();
    changed.push(("excluded", newcomer.as_str()));
    assert_eq!(upload(&t.app, path, c, "test.xlsx", &x, &changed).await.status, 409);
    let apply = || upload(&t.app, path, c, "test.xlsx", &x, &fields);
    let (a, b) = tokio::join!(apply(), apply());
    let mut statuses = [a.status, b.status];
    statuses.sort();
    assert_eq!(statuses, [200, 409]);
    let n=sqlx::query_as::<_,(i64,f64)>(r#"SELECT count(*),sum(l."chargedQuantity")::float8 FROM "LeaveRequest" l JOIN "LeaveRequestEvent" e ON e."requestId"=l.id
      WHERE l."organizationId"=$1 AND l.status='APPROVED' AND e.type='imported_from_planning' AND e.data->>'debitsBalance'='false'"#)
      .bind(&t.org).fetch_one(&t.db).await.unwrap();
    assert_eq!(n, (2, 1.5));
    assert_eq!(t.balance().await, before);
    fields[0].1 = "preview";
    fields.pop();
    let r = upload(&t.app, path, c, "test.xlsx", &x, &fields).await;
    assert_eq!(r.status, 200);
    assert!(r.body.contains("Rien à enregistrer.") && !r.body.contains("name=\"fingerprint\""));
}

#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn planning_import_2030_preview_apply_and_replay() {
    use rust_xlsxwriter::Format;
    let t = LeaveCase::new().await;
    let foreign = LeaveCase::new().await;
    t.promote().await;
    // Cette organisation a les profils système de l’installation initiale.
    sqlx::query(
        r#"INSERT INTO "AclRole"(id,"organizationId",name,"isSystem","sortOrder",permissions,"updatedAt")
        VALUES($1,$1,'Administration',true,0,'["user.manage","role.manage","request.approve.any"]',now()),
              ($2,$1,'Employé',true,200,'[]',now())"#,
    )
    .bind(&t.org)
    .bind(id())
    .execute(&t.db)
    .await
    .unwrap();
    sqlx::query(r#"INSERT INTO "UserAclRole"(id,"userId","roleId") VALUES($1,$2,$3)"#)
        .bind(id())
        .bind(&t.manager)
        .bind(&t.org)
        .execute(&t.db)
        .await
        .unwrap();
    sqlx::query(r#"UPDATE "User" SET "firstName"='Alice',"lastName"='Martin',"displayName"=NULL WHERE id=$1"#)
        .bind(&t.owner)
        .execute(&t.db)
        .await
        .unwrap();
    sqlx::query(r#"UPDATE "User" SET "firstName"='Bruno',"lastName"='Étranger',"displayName"=NULL WHERE id=$1"#)
        .bind(&foreign.owner)
        .execute(&foreign.db)
        .await
        .unwrap();
    sqlx::query(
        r#"INSERT INTO "Holiday"(id,"holidayCalendarId",date,name) VALUES($1,$2,'2030-01-01','Jour de test 2030')"#,
    )
    .bind(id())
    .bind(&t.org)
    .execute(&t.db)
    .await
    .unwrap();
    let existing = id();
    sqlx::query(
        r#"INSERT INTO "LeaveRequest"(id,"organizationId","userId","leaveTypeId","startDate","endDate","chargedQuantity",status,"updatedAt")
           VALUES($1,$2,$3,$4,'2030-01-03','2030-01-03',1,'APPROVED'::"LeaveRequestStatus",now())"#,
    )
    .bind(&existing)
    .bind(&t.org)
    .bind(&t.owner)
    .bind(&t.org)
    .execute(&t.db)
    .await
    .unwrap();
    let mut book = Workbook::new();
    let s = book.add_worksheet();
    s.set_name("2030").unwrap();
    let red = Format::new().set_background_color(0xAA0011u32);
    let grey = Format::new().set_background_color(0xD9D9D9u32);
    s.write_string(0, 0, "Janvier 2030").unwrap();
    for day in 1..=31usize {
        s.write_string(0, (day * 2 - 1) as u16, day.to_string()).unwrap();
        s.write_string(0, (day * 2) as u16, "").unwrap();
    }
    for (row, name) in [(1, "Alice"), (2, "Bruno")] {
        s.write_string(row, 0, name).unwrap();
        for day in 1..=31u16 {
            for half in 0..=1 {
                let col = day * 2 - 1 + half;
                let absent = if row == 1 { day <= 4 } else { day == 8 || (day == 7 && half == 1) };
                if absent {
                    s.write_blank(row, col, &red).unwrap();
                } else if matches!(day % 7, 5 | 6) {
                    s.write_blank(row, col, &grey).unwrap();
                } else {
                    s.write_string(row, col, "M").unwrap();
                }
            }
        }
    }
    let x = book.save_to_buffer().unwrap();
    async fn counts(t: &LeaveCase) -> (i64, i64, i64, i64, i64) {
        sqlx::query_as(r#"SELECT
            (SELECT count(*) FROM "User" WHERE "organizationId"=$1),
            (SELECT count(*) FROM "LeaveRequest" WHERE "organizationId"=$1),
            (SELECT count(*) FROM "ImportJob" WHERE "organizationId"=$1),
            (SELECT count(*) FROM "LeaveRequestEvent" e JOIN "LeaveRequest" r ON r.id=e."requestId" WHERE r."organizationId"=$1),
            (SELECT count(*) FROM "LeaveBalanceTransaction" b JOIN "LeaveBalanceAccount" a ON a.id=b."accountId"
             JOIN "User" u ON u.id=a."userId" WHERE u."organizationId"=$1)"#)
             .bind(&t.org).fetch_one(&t.db).await.unwrap()
    }
    let untouched = counts(&foreign).await;
    let original = counts(&t).await;
    let path = "/admin/import-planning";
    let c = &t.manager_cookie;
    assert_eq!(get(&t.app, path, c).await.status, 200);
    assert_eq!(upload(&t.app, path, &t.cookie, "planning.xlsx", &x, &[("action", "inspect")]).await.status, 403);
    let r = upload(&t.app, path, c, "planning.xlsx", &x, &[("action", "inspect")]).await;
    assert_eq!(r.status, 200);
    let digest = hidden(&r, "fileHash").to_owned();
    let fields = vec![
        ("action", "preview"),
        ("fileHash", digest.as_str()),
        ("sheet", "0"),
        ("from", "2030-01-01"),
        ("to", "2030-01-31"),
        ("createMissing", "1"),
        ("defaultLeaveTypeId", t.org.as_str()),
        ("absenceColors", "AA0011"),
        ("code0", ""),
    ];
    let r = upload(&t.app, path, c, "planning.xlsx", &x, &fields).await;
    assert_eq!(r.status, 200);
    assert!(r.body.contains("3 absence(s) à enregistrer, soit 3.5") && r.body.contains("1 compte(s) à créer"));
    let fingerprint = hidden(&r, "fingerprint").to_owned();
    let mut apply_fields = fields.clone();
    apply_fields[0] = ("action", "apply");
    apply_fields.push(("fingerprint", fingerprint.as_str()));
    assert_eq!(counts(&t).await, original);
    assert_eq!(upload(&t.app, path, &t.cookie, "planning.xlsx", &x, &apply_fields).await.status, 403);
    assert_eq!(counts(&t).await, original);
    let mut stale = apply_fields.clone();
    stale.push(("excluded", "Alice"));
    assert_eq!(upload(&t.app, path, c, "planning.xlsx", &x, &stale).await.status, 409);
    assert_eq!(counts(&t).await, original);
    let before = t.balance().await;
    let r = upload(&t.app, path, c, "planning.xlsx", &x, &apply_fields).await;
    assert_eq!(r.status, 200);
    assert!(r.body.contains("3 absence(s) enregistrée(s)") && r.body.contains("1 compte(s) créé(s)"));
    let imported = sqlx::query_as::<_, (String, String, String, String, String, String, f64, String)>(
        r#"SELECT l.id,l."userId",l."startDate"::text,l."endDate"::text,l."startPart"::text,l."endPart"::text,l."chargedQuantity"::float8,l.status::text
           FROM "LeaveRequest" l JOIN "LeaveRequestEvent" e ON e."requestId"=l.id
           WHERE l."organizationId"=$1 AND e.type='imported_from_planning'
           ORDER BY l."userId" ASC,l."startDate" ASC"#,
    )
    .bind(&t.org)
    .fetch_all(&t.db)
    .await
    .unwrap();
    assert_eq!(imported.len(), 3);
    let bruno_id = sqlx::query_scalar::<_, String>(
        r#"SELECT id FROM "User" WHERE "organizationId"=$1 AND "firstName"='Bruno' AND "mustChangePassword" AND role='EMPLOYEE' AND "displayName"='Bruno' AND "primaryTeamId" IS NULL"#,
    )
    .bind(&t.org)
    .fetch_one(&t.db)
    .await
    .unwrap();
    let mut rows = imported
        .iter()
        .map(|r| (r.2.as_str(), r.3.as_str(), r.4.as_str(), r.5.as_str(), r.6, r.7.as_str(), r.1.as_str()))
        .collect::<Vec<_>>();
    rows.sort_by_key(|r| r.0);
    assert_eq!(
        rows,
        [
            ("2030-01-02", "2030-01-02", "FULL", "FULL", 1., "APPROVED", t.owner.as_str()),
            ("2030-01-04", "2030-01-04", "FULL", "FULL", 1., "APPROVED", t.owner.as_str()),
            ("2030-01-07", "2030-01-08", "AFTERNOON", "FULL", 1.5, "APPROVED", bruno_id.as_str())
        ]
    );
    assert_eq!(imported.iter().map(|r| r.6).sum::<f64>(), 3.5);
    let ids = imported.iter().map(|r| r.0.clone()).collect::<Vec<_>>();
    let no_balance =
        sqlx::query_scalar::<_, i64>(r#"SELECT count(*) FROM "LeaveBalanceTransaction" WHERE "requestId"=ANY($1)"#)
            .bind(&ids)
            .fetch_one(&t.db)
            .await
            .unwrap();
    assert_eq!(no_balance, 0);
    let events = sqlx::query_scalar::<_, i64>(
        r#"SELECT count(*) FROM "LeaveRequestEvent" WHERE "requestId"=ANY($1) AND type='imported_from_planning'"#,
    )
    .bind(&ids)
    .fetch_one(&t.db)
    .await
    .unwrap();
    assert_eq!(events, 3);
    let acl = sqlx::query_scalar::<_, i64>(
        r#"SELECT count(*) FROM "UserAclRole" a JOIN "AclRole" r ON r.id=a."roleId"
            WHERE a."userId"=$1 AND r."organizationId"=$2 AND r."isSystem" AND r."sortOrder"=200"#,
    )
    .bind(&bruno_id)
    .bind(&t.org)
    .fetch_one(&t.db)
    .await
    .unwrap();
    assert_eq!(acl, 1);
    let job = sqlx::query_scalar::<_, i64>(r#"SELECT count(*) FROM "ImportJob" WHERE "organizationId"=$1 AND type='absences' AND status='APPLIED' AND "validRows"=3"#)
        .bind(&t.org)
        .fetch_one(&t.db)
        .await
        .unwrap();
    assert_eq!(job, 1);
    let audit: String = sqlx::query_scalar(
        r#"SELECT data::text FROM "AuditEvent" WHERE "organizationId"=$1 AND action='planning.import_apply'"#,
    )
    .bind(&t.org)
    .fetch_one(&t.db)
    .await
    .unwrap();
    assert!(!audit.contains("Alice") && !audit.contains("Bruno"));
    assert_eq!(t.balance().await, before);
    let expected = (original.0 + 1, original.1 + 3, original.2 + 1, original.3 + 3, original.4);
    assert_eq!(counts(&t).await, expected);
    assert_eq!(counts(&foreign).await, untouched);
    assert_eq!(upload(&t.app, path, c, "planning.xlsx", &x, &apply_fields).await.status, 409);
    let r = upload(&t.app, path, c, "planning.xlsx", &x, &fields).await;
    assert_eq!(r.status, 200);
    assert!(r.body.contains("Rien à enregistrer.") && !r.body.contains(r#"name="fingerprint""#));
    assert_eq!(counts(&t).await, expected);
    let profiles =
        || {
            sqlx::query_as::<_,(String,Option<String>)>(
        r#"SELECT "firstName","avatarColor" FROM "User" WHERE "organizationId"=$1 AND id IN ($2,$3) ORDER BY 1"#)
        .bind(&t.org).bind(&t.owner).bind(&bruno_id).fetch_all(&t.db)
        };
    let red_profiles =
        vec![("Alice".to_string(), Some("#AA0011".to_string())), ("Bruno".to_string(), Some("#AA0011".to_string()))];
    assert_eq!(profiles().await.unwrap(), red_profiles);
    let change = |color: &'static str| {
        sqlx::query(r#"UPDATE "User" SET "avatarColor"=$2 WHERE id=$1"#).bind(&t.owner).bind(color).execute(&t.db)
    };
    change("#123456").await.unwrap();
    let mut keep = fields.clone();
    keep.push(("preserveColors", "1"));
    let preserved = upload(&t.app, path, c, "planning.xlsx", &x, &keep).await;
    assert!(preserved.body.contains("Rien à enregistrer."));
    let r = upload(&t.app, path, c, "planning.xlsx", &x, &fields).await;
    assert!(
        r.body.contains("1 couleur(s) de profil à reprendre")
            && r.body.contains("#123456")
            && r.body.contains("#AA0011")
    );
    let mut repair = fields.clone();
    repair[0] = ("action", "apply");
    repair.push(("fingerprint", hidden(&r, "fingerprint")));
    change("#ABCDEF").await.unwrap();
    assert_eq!(upload(&t.app, path, c, "planning.xlsx", &x, &repair).await.status, 409);
    assert_eq!(profiles().await.unwrap()[0].1.as_deref(), Some("#ABCDEF"));
    let fresh = upload(&t.app, path, c, "planning.xlsx", &x, &fields).await;
    *repair.last_mut().unwrap() = ("fingerprint", hidden(&fresh, "fingerprint"));
    let fixed = upload(&t.app, path, c, "planning.xlsx", &x, &repair).await;
    assert_eq!(fixed.status, 200);
    assert!(
        fixed.body.contains("1 couleur(s) de profil reprise(s)") && fixed.body.contains("0 absence(s) enregistrée(s)")
    );
    assert_eq!(profiles().await.unwrap(), red_profiles);
    assert_eq!(counts(&t).await, (expected.0, expected.1, expected.2 + 1, expected.3, expected.4));
    assert_eq!(t.balance().await, before);
    let replay = upload(&t.app, path, c, "planning.xlsx", &x, &fields).await;
    assert!(replay.body.contains("Rien à enregistrer."));
    assert_eq!(counts(&foreign).await, untouched);
}
