use super::*;
#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn permission_grades_protect_management_and_overrides_are_tenant_local() {
    let t = LeaveCase::new().await;
    let other = LeaveCase::new().await;
    let c = &t.manager_cookie;
    let path = "/admin/roles";
    let save = |s: &str| post(&t.app, path, c, s.to_owned());
    let personal = format!("/admin/utilisateurs/{}/permissions", t.owner);
    let change = |effect: &str| post(&t.app, &personal, c, format!("permission=audit.view&effect={effect}"));
    assert_eq!(get(&t.app, path, c).await.status, 403);
    sqlx::query(
        r#"INSERT INTO "AclRole"(id,"organizationId",name,kind,level,permissions,"isSystem","updatedAt")
        VALUES($1,$1,'Administration','GRADE',10,'["role.manage","user.manage","request.approve.team"]',true,now())"#,
    )
    .bind(&t.org)
    .execute(&t.db)
    .await
    .unwrap();
    sqlx::query(r#"INSERT INTO "UserAclRole"(id,"userId","roleId") VALUES($1,$2,$1)"#)
        .bind(&t.org)
        .bind(&t.manager)
        .execute(&t.db)
        .await
        .unwrap();
    let roles = get(&t.app, path, c).await;
    assert_eq!(roles.status, 200);
    let editor = roles.body.split_once("Nouveau grade ou responsabilité").unwrap().1.split_once("</form>").unwrap().0;
    assert!(editor.contains(r#"<option value="GRADE" selected>Grade hiérarchique"#));
    assert!(editor.contains(r#"name="level" value="10""#));
    assert!(editor.contains("<legend>Demandes</legend>") && editor.contains("<legend>Soldes</legend>"));
    assert!(editor.contains(r#"name="permissions" value="request.approve.team""#));
    let balances = editor.split_once("<legend>Soldes</legend>").unwrap().1.split_once("</fieldset>").unwrap().0;
    let choices = balances
        .split("name=\"permissions\" value=\"")
        .skip(1)
        .map(|t| t.split_once('"').unwrap().0)
        .collect::<Vec<_>>();
    assert_eq!(
        choices,
        [
            "balance.view.self",
            "balance.view.team",
            "balance.adjustment.request.self",
            "balance.adjustment.approve.team",
            "balance.adjust",
            "balance.allocate"
        ]
    );
    assert!(roles.body.contains("Grade · niveau 10"));
    assert!(roles.body.contains("3 permissions · 1 assignation"));
    assert!(roles.body.contains("Calendriers de toutes les équipes"));
    let panel = format!("assign-{}", t.org);
    assert!(roles.body.contains(&format!(r#"popovertarget="{panel}""#)));
    let members = roles.body.split_once(&format!(r#"id="{panel}""#)).unwrap().1.split_once("</div>").unwrap().0;
    assert!(members.contains(&format!(r#"name="roleId" value="{}""#, t.org)));
    assert!(members.contains(&format!(r#"name="userId" value="{}""#, t.owner)));
    assert!(members.contains(r#"value="assign""#) && members.contains(r#"value="unassign""#));
    assert!(!members.contains(&other.owner));
    let display = get(&t.app, &personal, c).await;
    assert_eq!(display.status, 200);
    for marker in [
        "Filtrer les fonctionnalités",
        "Calendrier &amp; messagerie",
        "Pilotage avancé",
        "request.edit.self",
        "Hérité",
        "Autoriser",
        "Refuser",
    ] {
        assert!(display.body.contains(marker), "{marker}");
    }
    assert_eq!(get(&t.app, &format!("/admin/utilisateurs/{}/permissions", other.owner), c).await.status, 404);
    assert_eq!(get(&t.app, "/admin/audit", &t.cookie).await.status, 403);
    assert_eq!(change("ALLOW").await.status, 303);
    assert_eq!(get(&t.app, "/admin/audit", &t.cookie).await.status, 200);
    assert_eq!(change("DENY").await.status, 303);
    assert_eq!(get(&t.app, "/admin/audit", &t.cookie).await.status, 403);
    assert_eq!(change("INHERIT").await.status, 303);
    assert_eq!(get(&t.app, "/admin/audit", &t.cookie).await.status, 403);
    let allow = "permission=audit.view&effect=ALLOW".to_owned();
    assert_eq!(post(&t.app, &personal, &t.cookie, allow.clone()).await.status, 403);
    let foreign = format!("/admin/utilisateurs/{}/permissions", other.owner);
    assert_eq!(post(&t.app, &foreign, c, allow).await.status, 404);
    let overrides = sqlx::query_scalar::<_, i64>(
        r#"SELECT count(*) FROM "UserPermissionOverride" WHERE "userId" IN ($1,$2) AND permission='audit.view'"#,
    )
    .bind(&t.owner)
    .bind(&other.owner)
    .fetch_one(&t.db)
    .await
    .unwrap();
    assert_eq!(overrides, 0);
    let transitions = sqlx::query_as::<_, (Option<String>, Option<String>)>(
        r#"SELECT data->>'before', data->>'after' FROM "AuditEvent" WHERE "actorId"=$1 AND "organizationId"=$2
           AND action='user.permission_override' AND "subjectId"=$3 AND data->>'permission'='audit.view'"#,
    )
    .bind(&t.manager)
    .bind(&t.org)
    .bind(&t.owner)
    .fetch_all(&t.db)
    .await
    .unwrap();
    assert_eq!(transitions.len(), 3);
    for pair in [(None, Some("ALLOW")), (Some("ALLOW"), Some("DENY")), (Some("DENY"), None)] {
        assert!(transitions.iter().any(|(before, after)| (before.as_deref(), after.as_deref()) == pair));
    }
    let base = "name=Direction&kind=GRADE&color=%23001122&level=20&permissions=role.manage&permissions=user.manage";
    assert_eq!(save(&format!("action=create&{base}&permissions=unknown")).await.status, 422);
    assert_eq!(save(&format!("action=create&{base}")).await.status, 303);
    let role =
        sqlx::query_scalar::<_, String>(r#"SELECT id FROM "AclRole" WHERE "organizationId"=$1 AND name='Direction'"#)
            .bind(&t.org)
            .fetch_one(&t.db)
            .await
            .unwrap();
    let grant = format!("action=assign&userId={}&roleId={role}", t.manager);
    assert_eq!(save(&grant).await.status, 409);
    assert_eq!(save(&format!("action=update&roleId={role}&{base}&permissions=request.approve.team")).await.status, 303);
    assert_eq!(save(&grant).await.status, 303);
    // Un nouvel envoi après une réponse perdue ne crée pas une seconde attribution.
    assert_eq!(save(&grant).await.status, 303);
    let foreign_grant = format!("action=assign&userId={}&roleId={role}", other.owner);
    assert_eq!(save(&foreign_grant).await.status, 404);
    let granted = sqlx::query_scalar::<_, String>(r#"SELECT "userId" FROM "UserAclRole" WHERE "roleId"=$1"#)
        .bind(&role)
        .fetch_all(&t.db)
        .await
        .unwrap();
    assert_eq!(granted.as_slice(), std::slice::from_ref(&t.manager));
    assert_eq!(save(&format!("action=update&roleId={role}&{base}")).await.status, 409);
    assert_eq!(save(&format!("action=delete&roleId={role}")).await.status, 409);
    assert_eq!(save(&grant.replace("action=assign", "action=unassign")).await.status, 303);
    assert_eq!(save(&format!("action=unassign&roleId={}&userId={}", t.org, t.manager)).await.status, 409);
    assert_eq!(save(&format!("action=delete&roleId={role}")).await.status, 303);
    let audit = sqlx::query_scalar::<_, String>(
        r#"SELECT action FROM "AuditEvent" WHERE "actorId"=$1 AND "organizationId"=$2 AND "subjectId"=$1
           AND data->>'roleId'=$3 ORDER BY action"#,
    )
    .bind(&t.manager)
    .bind(&t.org)
    .bind(&role)
    .fetch_all(&t.db)
    .await
    .unwrap();
    assert_eq!(audit, ["role.assign", "role.unassign"]);
    assert_eq!(save(&format!("action=grade&roleId={}&level=9", t.org)).await.status, 303);
    assert_eq!(save(&format!("action=calendar&roleId={}&enabled=1", t.org)).await.status, 303);
    assert_eq!(save(&format!("action=delete&roleId={}", t.org)).await.status, 422);
    sqlx::query(r#"UPDATE "User" SET "isSuperAdmin"=true WHERE id=$1"#).bind(&t.owner).execute(&t.db).await.unwrap();
    assert_eq!(change("DENY").await.status, 403);
}
#[tokio::test]
#[ignore = "PostgreSQL jetable sur boucle locale uniquement"]
async fn first_custom_role_preserves_existing_access() {
    let t = LeaveCase::new().await;
    t.promote().await;
    let path = "/admin/roles";
    assert_eq!(
        post(&t.app, path, &t.manager_cookie, "action=create&name=Formation&kind=APP&color=%23001122&level=0".into())
            .await
            .status,
        303
    );
    assert_eq!(get(&t.app, path, &t.manager_cookie).await.status, 200);
    assert_eq!(get(&t.app, path, &t.cookie).await.status, 403);
    let roles=sqlx::query_as::<_,(String,i32)>(r#"SELECT u.role::text,r."sortOrder" FROM "User" u JOIN "UserAclRole" a ON a."userId"=u.id JOIN "AclRole" r ON r.id=a."roleId" WHERE u.id IN ($1,$2) ORDER BY 2"#)
    .bind(&t.owner).bind(&t.manager).fetch_all(&t.db).await.unwrap();
    assert_eq!(roles, vec![("ADMIN".into(), 0), ("EMPLOYEE".into(), 200)]);
}
