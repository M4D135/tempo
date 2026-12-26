//! Administration d'un compte dans l'espace courant. La ligne utilisateur
//! précède le sujet d'identité dans l'ordre des verrous.
use super::{
    fields::Fields,
    provision::{Credential, NewAccount},
    *,
};
use axum::{Form, extract::Query, response::Redirect};
use maud::{Markup, html};
use sqlx::{PgConnection, Row};
mod erase;
mod offboarding;
mod views;
pub(super) use offboarding::sweep;
pub(super) use views::page;
const PATH: &str = "/admin/utilisateurs";
fn invalid(msg: &'static str) -> Problem {
    Problem::rule(StatusCode::UNPROCESSABLE_ENTITY, "invalid_user", msg)
}
fn conflict(msg: &'static str) -> Problem {
    Problem::rule(StatusCode::CONFLICT, "user_conflict", msg)
}
fn missing() -> Problem {
    Problem::rule(StatusCode::NOT_FOUND, "user_not_found", "Compte introuvable.")
}
fn denied() -> Problem {
    Problem::denied("Vous ne pouvez pas gérer ce compte.")
}
fn host_only() -> Problem {
    Problem::denied("Cette opération doit être effectuée dans l’environnement principal.")
}
async fn require(tx: &mut PgConnection, u: &User, roles: bool) -> Result<bool> {
    let p = acl::effective(tx, u).await?;
    if !p.contains("user.manage") || roles && !p.contains("role.manage") {
        return Err(denied());
    }
    Ok(sqlx::query_scalar(r#"SELECT "isSuperAdmin" FROM "User" WHERE "organizationId"=$1 AND id=$2"#)
        .bind(&u.org)
        .bind(&u.id)
        .fetch_one(tx)
        .await?)
}
struct Account {
    id: String,
    email: String,
    role: String,
    name: String,
    admin: bool,
    founder: bool,
    subject: Option<String>,
    active: bool,
    temporary: bool,
    processed: bool,
    manager: Option<String>,
    avatar: Option<String>,
}
impl Account {
    async fn lock(tx: &mut PgConnection, u: &User, id: &str, founder: bool) -> Result<Self> {
        let r=sqlx::query(r#"SELECT u.id,u.email,u.role::text,coalesce(u."displayName",trim(u."firstName"||' '||u."lastName")) AS name,
           (EXISTS(SELECT FROM "UserAclRole" a JOIN "AclRole" r ON r.id=a."roleId" WHERE a."userId"=u.id AND r."organizationId"=$1 AND r."isSystem" AND r."sortOrder"=$3)
            OR (u.role='ADMIN' AND NOT EXISTS(SELECT FROM "AclRole" WHERE "organizationId"=$1) AND NOT EXISTS(SELECT FROM "UserAclRole" WHERE "userId"=u.id))) AS admin,
            u."isSuperAdmin",u."identitySubjectId",u.status='ACTIVE' AS active,u."temporaryContract",u."offboardingProcessedAt" IS NOT NULL AS processed,u."managerId",u."avatarImage"
            FROM "User" u WHERE u."organizationId"=$1 AND u.id=$2 AND u."deletedAt" IS NULL FOR UPDATE"#)
            .bind(&u.org).bind(id).bind(onboarding::sort_order("ADMIN")).fetch_optional(&mut *tx).await?.ok_or_else(missing)?;
        if r.try_get::<bool, _>("isSuperAdmin")? && !founder {
            return Err(denied());
        }
        Ok(Self {
            id: r.try_get("id")?,
            email: r.try_get("email")?,
            role: r.try_get("role")?,
            name: r.try_get("name")?,
            admin: r.try_get("admin")?,
            founder: r.try_get("isSuperAdmin")?,
            subject: r.try_get("identitySubjectId")?,
            active: r.try_get("active")?,
            temporary: r.try_get("temporaryContract")?,
            processed: r.try_get("processed")?,
            manager: r.try_get("managerId")?,
            avatar: r.try_get("avatarImage")?,
        })
    }
    async fn change(&self, tx: &mut PgConnection, mode: Authority, update: identity::Update) -> Result<()> {
        if let Some(id) = &self.subject {
            if mode != Authority::Host {
                return Err(host_only());
            }
            identity::admin_update(tx, id, update).await?;
        }
        Ok(())
    }
    async fn status(&self, tx: &mut PgConnection, u: &User, mode: Authority, active: bool) -> Result<bool> {
        if self.id == u.id {
            return Err(denied());
        }
        let status = if active { "ACTIVE" } else { "DISABLED" };
        let local = self.subject.is_some() && mode != Authority::Host;
        if !local {
            self.change(tx, mode, identity::Update::Status(status.into())).await?;
        }
        sqlx::query(r#"UPDATE "User" SET status=$3::text::"UserStatus","offboardingProcessedAt"=CASE WHEN $3='ACTIVE' THEN NULL ELSE "offboardingProcessedAt" END,"deactivatedAt"=CASE WHEN $3='ACTIVE' THEN NULL ELSE now() END,"updatedAt"=now() WHERE "organizationId"=$1 AND id=$2"#)
            .bind(&u.org).bind(&self.id).bind(status).execute(&mut *tx).await?;
        if !active {
            self.disconnect(tx).await?;
            sqlx::query(r#"UPDATE "Delegation" SET active=false WHERE "delegateId"=$1 AND active AND EXISTS(SELECT FROM "User" u WHERE u.id="delegatorId" AND u."organizationId"=$2)"#).bind(&self.id).bind(&u.org).execute(&mut *tx).await?;
        }
        Ok(local)
    }
    async fn disconnect(&self, tx: &mut PgConnection) -> Result<u64> {
        Ok(sqlx::query(r#"DELETE FROM "Session" WHERE "userId"=$1"#).bind(&self.id).execute(tx).await?.rows_affected())
    }
    async fn reset(&self, tx: &mut PgConnection, u: &User, mode: Authority, proof: &str) -> Result<()> {
        self.change(tx, mode, identity::Update::Password(proof.into(), None)).await?;
        sqlx::query(r#"UPDATE "User" SET "passwordHash"=$3,"mustChangePassword"=id<>$4,"updatedAt"=now() WHERE "organizationId"=$1 AND id=$2"#)
        .bind(&u.org).bind(&self.id).bind(proof).bind(&u.id).execute(&mut *tx).await?;
        self.disconnect(tx).await?;
        notify::audit(
            tx,
            &u.org,
            Some(&u.id),
            "user.set_password",
            "user",
            &self.id,
            json!({"targetEmail":self.email,"sessionsRevoked":true}),
        )
        .await
    }
}
fn profile<'a>(f: &'a Fields, email: &'a str, u: &User) -> Result<NewAccount<'a>> {
    if !crate::setup::valid_email(email) {
        return Err(invalid("Adresse e-mail invalide."));
    }
    let birth = f.text("birthDate", 10, false)?;
    let today = chrono::Utc::now().with_timezone(&u.zone).date_naive().to_string();
    if let Some(msg) = crate::people::birth_date_validation_error(birth, &today) {
        return Err(invalid(msg));
    }
    let optional = |k| f.text(k, 191, false).map(|s| (!s.is_empty()).then_some(s));
    Ok(NewAccount {
        email,
        first: f.text("firstName", 80, true)?,
        last: f.text("lastName", 80, false)?,
        roles: f.ids("systemRoles"),
        team: optional("primaryTeamId")?,
        manager: optional("managerId")?,
        schedule: optional("workScheduleId")?,
        site: optional("siteId")?,
        birth: (!birth.is_empty()).then_some(birth),
        visible: !birth.is_empty() && f.enabled("birthdayVisible"),
        auto_approve: f.enabled("autoApprove"),
        temporary_contract: f.enabled("temporaryContract"),
    })
}
async fn edit(
    tx: &mut PgConnection,
    u: &User,
    mode: Authority,
    target: &Account,
    d: &NewAccount<'_>,
    has_contract: bool,
) -> Result<()> {
    let id = &target.id;
    if d.manager == Some(id) {
        return Err(invalid("Une personne ne peut pas être son propre responsable."));
    }
    if *id == u.id && target.admin && !d.roles.iter().any(|r| r == "ADMIN") {
        return Err(conflict("Vous ne pouvez pas retirer votre propre accès Administration."));
    }
    let role = if d.roles.is_empty() { target.role.as_str() } else { provision::primary(&d.roles)? };
    if target.email != d.email {
        target.change(tx, mode, identity::Update::Email(d.email.into())).await?;
    }
    let temporary = if has_contract { d.temporary_contract } else { target.temporary };
    let name = crate::people::person_display_name(d.first, Some(d.last));
    let n=sqlx::query(r#"UPDATE "User" SET email=$3,"firstName"=$4,"lastName"=$5,"displayName"=$6,role=$7::text::"Role",
        "birthDate"=$8,"birthdayVisible"=$9,"autoApprove"=$10,"temporaryContract"=$11,"primaryTeamId"=$12,"managerId"=$13,
        "workScheduleId"=$14,"siteId"=$15,"updatedAt"=now() WHERE "organizationId"=$1 AND id=$2 AND "deletedAt" IS NULL
          AND ($12::text IS NULL OR EXISTS(SELECT FROM "Team" WHERE id=$12 AND "organizationId"=$1 AND active))
          AND ($13::text IS NULL OR EXISTS(SELECT FROM "User" WHERE id=$13 AND "organizationId"=$1 AND status='ACTIVE' AND "deletedAt" IS NULL))
          AND ($14::text IS NULL OR EXISTS(SELECT FROM "WorkSchedule" WHERE id=$14 AND "organizationId"=$1 AND active))
          AND ($15::text IS NULL OR EXISTS(SELECT FROM "Site" WHERE id=$15 AND "organizationId"=$1 AND active))"#)
        .bind(&u.org).bind(id).bind(d.email).bind(d.first).bind(d.last).bind(name).bind(role).bind(d.birth).bind(d.visible).bind(d.auto_approve).bind(temporary)
        .bind(d.team).bind(d.manager).bind(d.schedule).bind(d.site).execute(&mut *tx).await?.rows_affected();
    if n != 1 {
        return Err(conflict("Le rattachement demandé n’est plus disponible dans cet espace."));
    }
    provision::assign(tx, &u.org, id, &d.roles).await?;
    if acl::has_responsibilities(tx, &u.org, id).await? {
        let systems = sqlx::query_scalar::<_, bool>(
            r#"SELECT EXISTS(SELECT FROM "AclRole" WHERE "organizationId"=$1 AND "isSystem")"#,
        )
        .bind(&u.org)
        .fetch_one(&mut *tx)
        .await?;
        let manager = if systems {
            acl::assigned_management(tx, &u.org, id).await?
        } else {
            d.roles.iter().any(|r| r == "MANAGER")
        };
        if !manager {
            return Err(conflict(
                "Réattribuez d’abord les équipes, les suppléances et les collaborateurs de cette personne.",
            ));
        }
    }
    if let Some(team) = d.team {
        sqlx::query(r#"DELETE FROM "TeamMembership" WHERE "userId"=$1 AND "teamId"=$2"#)
            .bind(id)
            .bind(team)
            .execute(&mut *tx)
            .await?;
    }
    let mut data = json!({"role":role,"systemRoles":d.roles,"autoApprove":d.auto_approve});
    if temporary != target.temporary {
        data["temporaryContractChange"] = json!({"from":target.temporary,"to":temporary});
    }
    notify::audit(tx, &u.org, Some(&u.id), "user.update", "user", id, data).await
}
struct Command {
    u: User,
    f: Fields,
    mode: Authority,
    email: String,
    credential: Option<Credential>,
    proof: Option<String>,
}
async fn run(tx: &mut PgConnection, c: &Command) -> Result<()> {
    let Command { u, f, mode, email, credential, proof } = c;
    let action = f.get("action");
    let founder = require(tx, u, true).await?;
    if matches!(action, "create" | "update") {
        let d = profile(f, email, u)?;
        if let Some(manager) = d.manager
            && !acl::management(tx, &u.org, manager).await?
        {
            return Err(invalid("Le responsable doit pouvoir valider les demandes de son équipe."));
        }
        if action == "create" {
            let id = d.create(tx, &u.org, *mode, credential.as_ref().ok_or_else(Problem::internal)?).await?;
            return notify::audit(tx,&u.org,Some(&u.id),"user.create","user",&id,json!({"email":email,"role":provision::primary(&d.roles)?,"systemRoles":d.roles,"autoApprove":d.auto_approve,"temporaryContract":d.temporary_contract})).await;
        }
        let target = Account::lock(tx, u, f.text("userId", 191, true)?, founder).await?;
        return edit(tx, u, *mode, &target, &d, f.raw("temporaryContract").is_some()).await;
    }
    let target = Account::lock(tx, u, f.text("userId", 191, true)?, founder).await?;
    match action {
        "deactivate" | "reactivate" => {
            let active = action == "reactivate";
            let local = target.status(tx, u, *mode, active).await?;
            notify::audit(
                tx,
                &u.org,
                Some(&u.id),
                if active { "user.reactivate" } else { "user.deactivate" },
                "user",
                &target.id,
                if local { json!({"scope":"local"}) } else { json!({}) },
            )
            .await
        }
        "password" => target.reset(tx, u, *mode, proof.as_deref().ok_or_else(Problem::internal)?).await,
        _ => Err(invalid("Opération inconnue.")),
    }
}
pub(super) async fn save(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Form(f): Form<Fields>,
) -> Result<Response> {
    let u = User::require(u)?;
    match f.get("action") {
        "preview" | "offboard" => return offboarding::handle(&app, u, f).await,
        "delete" => return erase::handle(&app, u, f).await,
        _ => {}
    }
    let mode = app.config.authority;
    let mut conn = app.config.pool.acquire().await?;
    require(&mut conn, &u, true).await?;
    drop(conn);
    let email = f.text("email", 320, false)?.to_lowercase();
    let mut credential = None;
    let mut proof = None;
    match f.get("action") {
        "create" => {
            let d = profile(&f, &email, &u)?;
            provision::primary(&d.roles)?;
            credential = Some(Credential::prepare(mode).await?);
        }
        "password" => {
            let value = f.raw("password").unwrap_or_default();
            if !(10..=128).contains(&value.encode_utf16().count()) || value.contains('\0') {
                return Err(invalid("Choisissez entre 10 et 128 caractères."));
            }
            proof = Some(identity::hash(value.to_owned()).await?);
        }
        _ => {}
    }
    let c = Command { u, f, mode, email, credential, proof };
    store::serializable(&app.config.pool, &c, |tx, c| Box::pin(run(tx, c))).await?;
    Ok(if let Some(p) = &c.credential {
        provision::receipt(&c.email, p, PATH)
    } else {
        Redirect::to(PATH).into_response()
    })
}
