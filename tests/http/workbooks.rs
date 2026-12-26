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
    assert_eq!(get(&t.app, path, c).await.status, 200);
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
