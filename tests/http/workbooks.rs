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
