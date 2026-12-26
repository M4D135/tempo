//! Création atomique de l’identité et du compte sur l’hôte. Un client de
//! l’autorité partagée ne peut jamais substituer un mot de passe local.
use super::*;
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use rand::seq::IndexedRandom;
use sqlx::PgConnection;

pub(super) const ROLES: [&str; 4] = ["ADMIN", "MANAGER", "AUDITOR", "EMPLOYEE"];

pub(super) fn primary(roles: &[String]) -> Result<&'static str> {
    if roles.is_empty() || roles.iter().any(|r| !ROLES.contains(&r.as_str())) {
        return Err(Problem::rule(
            StatusCode::UNPROCESSABLE_ENTITY,
            "invalid_role",
            "Sélectionnez au moins un profil valide.",
        ));
    }
    ROLES.into_iter().find(|r| roles.iter().any(|s| s == r)).ok_or_else(Problem::internal)
}
pub(super) async fn assign(tx: &mut PgConnection, org: &str, user: &str, roles: &[String]) -> Result<()> {
    let available = sqlx::query_as::<_, (String, i32)>(
        r#"SELECT id,"sortOrder" FROM "AclRole" WHERE "organizationId"=$1 AND "isSystem" FOR SHARE"#,
    )
    .bind(org)
    .fetch_all(&mut *tx)
    .await?;
    if available.is_empty() {
        return Ok(());
    }
    let mut ids = Vec::new();
    for role in roles {
        let rank = onboarding::sort_order(role);
        let mut matches = available.iter().filter(|(_, r)| *r == rank);
        let Some((id, _)) = matches.next().filter(|_| matches.next().is_none()) else {
            return Err(Problem::rule(
                StatusCode::CONFLICT,
                "system_role_missing",
                "Un profil système est manquant ou ambigu.",
            ));
        };
        if !ids.contains(id) {
            ids.push(id.clone())
        }
    }
    sqlx::query(r#"DELETE FROM "UserAclRole" a USING "AclRole" r,"User" u WHERE r.id=a."roleId" AND r."organizationId"=$1 AND r."isSystem" AND u.id=a."userId" AND u."organizationId"=$1 AND u.id=$2"#)
        .bind(org).bind(user).execute(&mut *tx).await?;
    for role in ids {
        let n=sqlx::query(r#"INSERT INTO "UserAclRole"(id,"userId","roleId") SELECT $1,id,$2 FROM "User" WHERE id=$3 AND "organizationId"=$4"#)
           .bind(Uuid::new_v4().simple().to_string()).bind(role).bind(user).bind(org).execute(&mut *tx).await?.rows_affected();
        if n != 1 {
            return Err(Problem::denied("Compte hors de cette organisation."));
        }
    }
    Ok(())
}
pub(super) struct Credential {
    pub temporary: String,
    pub proof: String,
}
impl Credential {
    pub async fn prepare(authority: Authority) -> Result<Self> {
        if authority == Authority::Client {
            return Err(Problem::rule(
                StatusCode::FORBIDDEN,
                "identity_host_only",
                "Cette opération doit être effectuée sur l’environnement principal.",
            ));
        }
        let temporary = URL_SAFE_NO_PAD.encode(rand::random::<[u8; 9]>());
        let proof = identity::hash(temporary.clone()).await?;
        Ok(Self { temporary, proof })
    }
}
#[derive(Default)]
pub(super) struct NewAccount<'a> {
    pub email: &'a str,
    pub first: &'a str,
    pub last: &'a str,
    pub roles: Vec<String>,
    pub team: Option<&'a str>,
    pub manager: Option<&'a str>,
    pub schedule: Option<&'a str>,
    pub site: Option<&'a str>,
    pub birth: Option<&'a str>,
    pub visible: bool,
    pub auto_approve: bool,
    pub temporary_contract: bool,
}
impl NewAccount<'_> {
    pub async fn create(
        &self,
        tx: &mut PgConnection,
        org: &str,
        authority: Authority,
        credential: &Credential,
    ) -> Result<String> {
        let role = primary(&self.roles)?;
        let exists: bool = sqlx::query_scalar(r#"SELECT EXISTS(SELECT FROM "User" WHERE email=$1)"#)
            .bind(self.email)
            .fetch_one(&mut *tx)
            .await?;
        if exists {
            return Err(Problem::rule(
                StatusCode::CONFLICT,
                "account_exists",
                "Un compte existe déjà avec cet identifiant.",
            ));
        }
        let subject = match authority {
            Authority::Local => None,
            Authority::Client => return Err(Problem::denied("Cette opération est réservée à l’hôte.")),
            Authority::Host => {
                let id = Uuid::new_v4().simple().to_string();
                let inserted=sqlx::query(r#"INSERT INTO "IdentitySubject"(id,email,"passwordHash","passwordChangedAt","updatedAt") VALUES($1,$2,$3,now(),now()) ON CONFLICT(email) DO NOTHING"#)
                   .bind(&id).bind(self.email).bind(&credential.proof).execute(&mut *tx).await?.rows_affected();
                if inserted != 1 {
                    return Err(Problem::rule(
                        StatusCode::CONFLICT,
                        "identity_exists",
                        "Une identité existe déjà dans l’environnement principal.",
                    ));
                }
                Some(id)
            }
        };
        let id = Uuid::new_v4().simple().to_string();
        let name = crate::people::person_display_name(self.first, Some(self.last));
        let emoji = EMOJIS.choose(&mut rand::rng()).ok_or_else(Problem::internal)?;
        let color = COLORS.choose(&mut rand::rng()).ok_or_else(Problem::internal)?;
        let n=sqlx::query(r#"INSERT INTO "User"(id,"organizationId",email,"firstName","lastName","displayName",role,"passwordHash","mustChangePassword","identitySubjectId","identitySource","avatarEmoji","avatarColor","primaryTeamId","managerId","workScheduleId","siteId","birthDate","birthdayVisible","autoApprove","temporaryContract","updatedAt")
          SELECT $1,$2,$3,$4,$5,$6,$7::text::"Role",$8,true,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,now()
          WHERE ($13::text IS NULL OR EXISTS(SELECT FROM "Team" WHERE id=$13 AND "organizationId"=$2 AND active))
            AND ($14::text IS NULL OR EXISTS(SELECT FROM "User" WHERE id=$14 AND "organizationId"=$2 AND status='ACTIVE' AND "deletedAt" IS NULL))
            AND ($15::text IS NULL OR EXISTS(SELECT FROM "WorkSchedule" WHERE id=$15 AND "organizationId"=$2 AND active))
            AND ($16::text IS NULL OR EXISTS(SELECT FROM "Site" WHERE id=$16 AND "organizationId"=$2 AND active))"#)
          .bind(&id).bind(org).bind(self.email).bind(self.first).bind(self.last).bind(name).bind(role).bind(&credential.proof)
          .bind(&subject).bind(if subject.is_some(){"shared"}else{"local"}).bind(emoji).bind(color).bind(self.team).bind(self.manager)
          .bind(self.schedule).bind(self.site).bind(self.birth).bind(self.visible && self.birth.is_some()).bind(self.auto_approve).bind(self.temporary_contract)
          .execute(&mut *tx).await?.rows_affected();
        if n != 1 {
            return Err(Problem::rule(
                StatusCode::CONFLICT,
                "invalid_reference",
                "Le rattachement demandé n’est plus disponible dans cet espace.",
            ));
        }
        assign(tx, org, &id, &self.roles).await?;
        Ok(id)
    }
}
const EMOJIS: &[&str] = &[
    "😀",
    "😄",
    "😅",
    "😂",
    "😊",
    "🥰",
    "🤩",
    "😎",
    "🤓",
    "🫡",
    "🥳",
    "🫠",
    "🤪",
    "🤠",
    "🥸",
    "😇",
    "🎮",
    "🕹️",
    "👾",
    "🎲",
    "♟️",
    "🧩",
    "🃏",
    "🎯",
    "🏆",
    "🥷",
    "⚔️",
    "🛡️",
    "🏹",
    "💎",
    "🗺️",
    "🏴‍☠️",
    "🚀",
    "🛸",
    "🛰️",
    "🧑‍🚀",
    "👽",
    "🤖",
    "🔮",
    "🪄",
    "✨",
    "🌙",
    "🪐",
    "☄️",
    "🧙",
    "🧚",
    "🐉",
    "🦄",
    "🐶",
    "🐱",
    "🦊",
    "🐼",
    "🐸",
    "🐙",
    "🐲",
    "🦖",
    "🐢",
    "🦈",
    "🦉",
    "🐺",
    "🦁",
    "🐯",
    "🐨",
    "🐧",
    "🦦",
    "🦥",
    "🦝",
    "🦋",
    "🌞",
    "⭐",
    "🌟",
    "🌈",
    "☀️",
    "⛅",
    "❄️",
    "🌊",
    "🌴",
    "🌲",
    "🍀",
    "🌻",
    "🌺",
    "🌸",
    "🍄",
    "🪴",
    "🌍",
    "🌋",
    "🏔️",
    "🏝️",
    "🎨",
    "🖌️",
    "🎭",
    "🎬",
    "📸",
    "🎸",
    "🎹",
    "🎷",
    "🥁",
    "🎧",
    "🎤",
    "🎼",
    "📚",
    "✍️",
    "🪩",
    "🎪",
    "⚽",
    "🏀",
    "🏉",
    "🎾",
    "🏓",
    "🏸",
    "🥊",
    "🥋",
    "🛹",
    "🚴",
    "🏊",
    "🧗",
    "🏄",
    "⛷️",
    "⛺",
    "🧭",
    "☕",
    "🫖",
    "🥐",
    "🍞",
    "🍕",
    "🌮",
    "🍣",
    "🍜",
    "🍩",
    "🍪",
    "🍫",
    "🍓",
    "🍉",
    "🥑",
    "🍺",
    "🥂",
    "⚡",
    "🔥",
    "💫",
    "💥",
    "❤️",
    "🧡",
    "💛",
    "💚",
    "💙",
    "💜",
    "🖤",
    "🤍",
    "🤘",
    "✌️",
    "🖖",
    "💪",
];
const COLORS: &[&str] = &[
    "#5457D6", "#0EA5A0", "#E05C6E", "#D68A2E", "#2F7FD0", "#7C5CE0", "#3E9B5F", "#FF6B5E", "#C026D3", "#DB2777",
    "#EA580C", "#CA8A04", "#65A30D", "#059669", "#0891B2", "#2563EB", "#4F46E5", "#9333EA", "#BE123C", "#0F766E",
    "#B45309", "#15803D", "#0369A1", "#6D28D9",
];
pub(super) fn receipt(login: &str, credential: &Credential, back: &str) -> Response {
    pages::layout(
        "Accès provisoire",
        maud::html! {
            section.form{h1{"Accès provisoire"}p{(login)}
            p{"Transmettez ce mot de passe provisoire par un canal sécurisé. Il sera demandé uniquement à la première connexion."}
            p{code{(&credential.temporary)}} a href=(back){"Terminer"}}
        },
        true,
    )
}
