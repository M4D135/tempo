//! Les avatars sont des pièces privées. La base conserve les chemins relatifs
//! des deux générations de l'application. Aucun nom du formulaire n'est repris.
use super::{
    image_store::{Folder, MAX_BYTES},
    *,
};
use crate::people::*;
use axum::{
    body::Bytes,
    extract::{Multipart, Path},
    response::Redirect,
};
use sqlx::{PgConnection, Row};

pub(super) const BODY_LIMIT: usize = MAX_BYTES + 65536;
const BLOCKED: &str = "Cette équipe ne fait pas partie de votre périmètre.";
fn invalid(message: &str) -> Problem {
    Problem::rule(StatusCode::UNPROCESSABLE_ENTITY, "invalid_avatar", message)
}
fn rule(e: crate::DomainError) -> Problem {
    Problem::rule(StatusCode::UNPROCESSABLE_ENTITY, e.code, e.message)
}

pub(super) async fn image(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    path: MatchedPath,
    Path(id): Path<String>,
) -> Result<Response> {
    let u = match User::require(u) {
        Ok(user) => user,
        Err(Problem(status, ..)) => return Ok(status.into_response()),
    };
    let (folder, q) = if path.as_str() == "/avatars/{id}" {
        (Folder::Users, r#"SELECT "avatarImage" FROM "User" WHERE id=$1 AND "organizationId"=$2"#)
    } else {
        (
            Folder::Teams,
            r#"SELECT "avatarValue" FROM "Team" WHERE id=$1 AND "organizationId"=$2 AND "avatarKind"='IMAGE'"#,
        )
    };
    let Some(stored) = sqlx::query_scalar::<_, Option<String>>(q)
        .bind(id)
        .bind(&u.org)
        .fetch_optional(&app.config.pool)
        .await?
        .flatten()
    else {
        return Ok(StatusCode::NOT_FOUND.into_response());
    };
    let root = app.config.uploads.clone();
    let Some((mime, data)) =
        tokio::task::spawn_blocking(move || folder.read(&root, &stored)).await.map_err(|_| Problem::internal())?
    else {
        return Ok(StatusCode::NOT_FOUND.into_response());
    };
    Ok((
        [
            (header::CONTENT_TYPE, mime),
            (header::CONTENT_DISPOSITION, "inline"),
            (header::CACHE_CONTROL, "private, no-store"),
        ],
        data,
    )
        .into_response())
}

const EMOJIS: &[&str] = &[
    "🌟", "🚀", "🧭", "🛠️", "🎯", "🧩", "⚡", "🌈", "🦊", "🐼", "🦉", "🐙", "🐢", "🦋", "🐬", "🦦", "🎮", "🕹️", "👾",
    "🎲", "♟️", "🏆", "💎", "🗺️", "🔮", "🪄", "✨", "🌙", "🪐", "☄️", "🤖", "🛸", "🎨", "🎸", "🎧", "🎬", "📚", "📸",
    "🎭", "🪩", "☕", "🍕", "🥐", "🍉", "🌮", "🍩", "🥑", "🥂",
];
pub(super) async fn random_emoji(tx: &mut PgConnection, org: &str, id: &str) -> Result<String> {
    use rand::seq::IndexedRandom;
    let used=sqlx::query_scalar::<_,String>(r#"SELECT DISTINCT "avatarValue" FROM "Team" WHERE "organizationId"=$1 AND id<>$2 AND "avatarKind"='EMOJI' AND "avatarValue" IS NOT NULL"#).bind(org).bind(id).fetch_all(tx).await?;
    let free = EMOJIS.iter().copied().filter(|e| !used.iter().any(|s| s == *e)).collect::<Vec<_>>();
    let choices = if free.is_empty() { EMOJIS } else { &free };
    Ok(choices.choose(&mut rand::rng()).ok_or_else(Problem::internal)?.to_string())
}

pub(super) struct Scope {
    pub all: bool,
    pub assigned: bool,
}
impl Scope {
    pub(super) async fn load(tx: &mut PgConnection, u: &User) -> Result<Self> {
        let p = acl::effective(tx, u).await?;
        Ok(Self { all: p.contains("team.manage"), assigned: p.contains("coverage.rule.manage.assigned") })
    }
    pub(super) async fn teams(
        &self,
        tx: &mut PgConnection,
        u: &User,
        id: Option<&str>,
    ) -> Result<Vec<sqlx::postgres::PgRow>> {
        if !self.all && !self.assigned {
            return Ok(vec![]);
        }
        Ok(sqlx::query(r#"SELECT t.id,t.name,t.color,t."avatarKind"::text AS kind,t."avatarValue" AS value,t."avatarZoom",t."avatarOffsetX",t."avatarOffsetY"
            FROM "Team" t WHERE t."organizationId"=$1 AND ($2::text IS NULL OR t.id=$2) AND
            ($3 OR (t.active AND (t."managerId"=$4 OR EXISTS (SELECT FROM "TeamRuleEditor" e WHERE e."teamId"=t.id AND e."userId"=$4 AND e.role IN ('OWNER','DEPUTY')))))
            ORDER BY t.name,t.id"#).bind(&u.org).bind(id).bind(self.all).bind(&u.id).fetch_all(tx).await?)
    }
}

enum Change {
    Emoji(String),
    Image(String, AvatarImageMetadata),
    Frame,
    Reset,
}
struct Edit {
    change: Change,
    color: Option<String>,
    frame: AvatarFraming,
}
struct Subject {
    user: User,
    team: Option<String>,
}
impl Subject {
    fn folder(&self) -> Folder {
        if self.team.is_some() { Folder::Teams } else { Folder::Users }
    }
    async fn current(&self, tx: &mut PgConnection) -> Result<(String, Option<String>)> {
        let u = &self.user;
        let scope = Scope::load(tx, u).await?;
        if let Some(id) = &self.team {
            let row = scope.teams(tx, u, Some(id)).await?.pop().ok_or_else(|| Problem::denied(BLOCKED))?;
            let kind: String = row.try_get("kind")?;
            let old = if kind == "IMAGE" { row.try_get("value")? } else { None };
            return Ok((kind, old));
        }
        let old = sqlx::query_scalar::<_, Option<String>>(
            r#"SELECT "avatarImage" FROM "User" WHERE "organizationId"=$1 AND id=$2"#,
        )
        .bind(&u.org)
        .bind(&u.id)
        .fetch_one(tx)
        .await?;
        Ok((if old.is_some() { "IMAGE" } else { "EMOJI" }.to_owned(), old))
    }
    async fn update(&self, tx: &mut PgConnection, edit: &Edit) -> Result<Option<String>> {
        let (kind, old) = self.current(tx).await?;
        let u = &self.user;
        let id = self.team.as_ref().unwrap_or(&u.id);
        let team = self.team.is_some();
        let f = &edit.frame;
        let color = &edit.color;
        let (action, emoji, image, data) = match &edit.change {
            Change::Frame => {
                let data = if team {
                    json!({"kind":kind.to_lowercase(),"color":color,"framing":f})
                } else {
                    json!({"zoom":f.zoom,"offsetX":f.offset_x,"offsetY":f.offset_y,"color":color})
                };
                ("frame", None, None, data)
            }
            Change::Reset if team => {
                let e = random_emoji(tx, &u.org, id).await?;
                let data = json!({"kind":"emoji","emoji":e});
                ("reset", Some(e), None, data)
            }
            Change::Reset => ("clear", None, None, json!({})),
            Change::Emoji(e) => {
                let mut data = json!({"kind":"emoji","framing":f});
                if team {
                    data["emoji"] = json!(e);
                    data["color"] = json!(color)
                }
                ("update", Some(e.clone()), None, data)
            }
            Change::Image(name, m) => {
                let mut data = json!({"kind":if m.frames>1{"animated_image"}else{"image"},"width":m.width,"height":m.height,"frames":m.frames,"framing":f});
                if team {
                    data["color"] = json!(color)
                }
                ("update", None, Some(name.clone()), data)
            }
        };
        let frame_only = matches!(edit.change, Change::Frame);
        let subject = if team { "team" } else { "user" };
        if team {
            sqlx::query(r#"UPDATE "Team" SET color=COALESCE($3,color),"avatarZoom"=$4,"avatarOffsetX"=$5,"avatarOffsetY"=$6,
                "avatarKind"=CASE WHEN $7 THEN "avatarKind" WHEN $8::text IS NOT NULL THEN 'IMAGE'::"AvatarKind" ELSE 'EMOJI'::"AvatarKind" END,
                "avatarValue"=CASE WHEN $7 THEN "avatarValue" ELSE COALESCE($8,$9) END
                WHERE "organizationId"=$1 AND id=$2"#)
              .bind(&u.org).bind(id).bind(color).bind(f.zoom).bind(f.offset_x).bind(f.offset_y).bind(frame_only).bind(image).bind(emoji).execute(&mut *tx).await?;
        } else {
            sqlx::query(
                r#"UPDATE "User" SET "avatarColor"=CASE WHEN $8::text IS NULL THEN $3 ELSE "avatarColor" END,
                "avatarZoom"=$4,"avatarOffsetX"=$5,"avatarOffsetY"=$6,
                "avatarImage"=CASE WHEN $7 THEN "avatarImage" ELSE $8 END,
                "avatarEmoji"=CASE WHEN $7 THEN "avatarEmoji" ELSE $9 END,"updatedAt"=now()
                WHERE "organizationId"=$1 AND id=$2"#,
            )
            .bind(&u.org)
            .bind(id)
            .bind(color)
            .bind(f.zoom)
            .bind(f.offset_x)
            .bind(f.offset_y)
            .bind(frame_only)
            .bind(image)
            .bind(emoji)
            .execute(&mut *tx)
            .await?;
        }
        notify::audit(tx, &u.org, Some(&u.id), &format!("{subject}.avatar.{action}"), subject, id, data).await?;
        Ok(if frame_only { None } else { old })
    }
}

#[derive(Default)]
struct Input {
    action: String,
    emoji: String,
    color: String,
    frame: AvatarFraming,
    file: Option<Bytes>,
}
impl Input {
    async fn parse(mut form: Multipart) -> Result<Self> {
        let mut input = Self::default();
        let bad = || invalid("Formulaire invalide.");
        let mut seen = std::collections::HashSet::new();
        while let Some(field) = form.next_field().await.map_err(|_| bad())? {
            let name = field.name().ok_or_else(bad)?.to_owned();
            if seen.len() >= 8 || !seen.insert(name.clone()) {
                return Err(bad());
            }
            if name == "avatar" {
                let b = field.bytes().await.map_err(|_| bad())?;
                if b.len() > MAX_BYTES {
                    return Err(invalid("Image trop lourde (5 Mo maximum)."));
                }
                input.file = Some(b);
                continue;
            }
            let v = field.text().await.map_err(|_| bad())?;
            if v.encode_utf16().count() > 64 {
                return Err(bad());
            }
            match name.as_str() {
                "action" => input.action = v,
                "emojiValue" => input.emoji = v,
                "color" => input.color = v.trim().to_ascii_uppercase(),
                "zoom" => input.frame.zoom = v.parse().map_err(|_| bad())?,
                "offsetX" => input.frame.offset_x = v.parse().map_err(|_| bad())?,
                "offsetY" => input.frame.offset_y = v.parse().map_err(|_| bad())?,
                _ => return Err(bad()),
            }
        }
        Ok(input)
    }
    async fn prepare(self, app: &App, subject: &Subject) -> Result<Edit> {
        if self.action == "reset" {
            return Ok(Edit { change: Change::Reset, frame: Default::default(), color: None });
        }
        let frame = normalize_avatar_framing(self.frame).map_err(rule)?;
        let color = if subject.team.is_some() || self.action != "image" {
            if !self.color.strip_prefix('#').is_some_and(|s| s.len() == 6 && s.bytes().all(|b| b.is_ascii_hexdigit())) {
                return Err(invalid("Couleur invalide."));
            }
            Some(self.color)
        } else {
            None
        };
        let change = match self.action.as_str() {
            "frame" => Change::Frame,
            "emoji" => Change::Emoji(normalize_avatar_emoji(&self.emoji).map_err(rule)?),
            "image" => {
                let data = self.file.filter(|d| !d.is_empty()).ok_or_else(|| invalid("Sélectionnez une image."))?;
                let fmt = sniff_avatar_image(&data).ok_or_else(|| {
                    invalid("Format non pris en charge. Choisissez un fichier PNG, JPEG, WebP ou GIF.")
                })?;
                let meta = validate_avatar_image_metadata(&data, fmt).map_err(rule)?;
                let root = app.config.uploads.clone();
                let folder = subject.folder();
                let stored = tokio::task::spawn_blocking(move || folder.write(&root, &data, fmt))
                    .await
                    .map_err(|_| Problem::internal())?
                    .map_err(|_| Problem::internal())?;
                Change::Image(stored, meta)
            }
            _ => return Err(invalid("Opération inconnue.")),
        };
        Ok(Edit { change, color, frame })
    }
}

async fn save(app: App, subject: Subject, form: Multipart) -> Result<Redirect> {
    let db = &app.config.pool;
    if subject.team.is_some() {
        let mut conn = db.acquire().await?;
        subject.current(&mut conn).await?;
    }
    let edit = Input::parse(form).await?.prepare(&app, &subject).await?;
    let folder = subject.folder();
    let result = store::serializable(db, &(&subject, &edit), |tx, (s, e)| Box::pin(s.update(tx, e))).await;
    let discard = match (&result, &edit.change) {
        (Ok(old), _) => old.as_ref(),
        (Err(_), Change::Image(file, _)) => Some(file),
        _ => None,
    };
    if let Some(file) = discard {
        // Une erreur de connexion à la validation peut cacher une écriture réussie.
        // On garde aussi les fichiers partagés par les anciens imports.
        let q = if subject.team.is_some() {
            r#"SELECT NOT EXISTS(SELECT FROM "Team" WHERE "organizationId"=$1 AND "avatarKind"='IMAGE' AND "avatarValue"=$2)"#
        } else {
            r#"SELECT NOT EXISTS(SELECT FROM "User" WHERE "organizationId"=$1 AND "avatarImage"=$2)"#
        };
        if let Ok(true) = sqlx::query_scalar::<_, bool>(q).bind(&subject.user.org).bind(file).fetch_one(db).await {
            let root = app.config.uploads.clone();
            let name = file.clone();
            let _ = tokio::task::spawn_blocking(move || folder.remove(&root, &name)).await;
        }
    }
    result?;
    Ok(Redirect::to("/profil"))
}

pub(super) async fn personal(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    form: Multipart,
) -> Result<Redirect> {
    save(app, Subject { user: User::require(u)?, team: None }, form).await
}
pub(super) async fn team(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    Path(id): Path<String>,
    form: Multipart,
) -> Result<Redirect> {
    save(app, Subject { user: User::require(u)?, team: Some(id) }, form).await
}
