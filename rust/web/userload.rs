//! Import en deux passes. L'aperçu et la confirmation emploient le même
//! analyseur. Aucun fichier ni accès provisoire n'est enregistré en clair.
use super::{
    provision::{Credential, NewAccount},
    workbooks::{Upload, invalid},
    *,
};
use crate::{user_import::*, workbook::ReadMode};
use axum::extract::Multipart;
use maud::{Markup, html};
use sha2::{Digest, Sha256};
use sqlx::PgConnection;
use std::collections::{BTreeMap, BTreeSet};

const PATH: &str = "/admin/import-utilisateurs";
const MAX: usize = 2 * 1024 * 1024;
pub(super) const LIMIT: usize = MAX + 128 * 1024;

async fn require(tx: &mut PgConnection, u: &User) -> Result<()> {
    let p = acl::effective(tx, u).await?;
    if !p.contains("user.manage") || !p.contains("role.manage") {
        return Err(Problem::denied("Permissions utilisateur et rôles requises pour cet import."));
    }
    Ok(())
}

struct Directory {
    users: BTreeMap<String, String>,
    teams: BTreeMap<String, String>,
    applied: bool,
}
impl Directory {
    async fn read(tx: &mut PgConnection, u: &User, digest: &str) -> Result<Self> {
        require(tx, u).await?;
        let applied=sqlx::query_scalar(r#"SELECT EXISTS(SELECT FROM "ImportJob" WHERE "organizationId"=$1 AND "fileHash"=$2 AND status='APPLIED')"#)
            .bind(&u.org).bind(digest).fetch_one(&mut *tx).await?;
        let users = sqlx::query_as::<_, (String, String)>(r#"SELECT email,id FROM "User" WHERE "organizationId"=$1"#)
            .bind(&u.org)
            .fetch_all(&mut *tx)
            .await?
            .into_iter()
            .collect();
        let teams = sqlx::query_as::<_, (String, String)>(
            r#"SELECT name,id FROM "Team" WHERE "organizationId"=$1 AND active ORDER BY id"#,
        )
        .bind(&u.org)
        .fetch_all(&mut *tx)
        .await?
        .into_iter()
        .map(|(k, v)| (normalize_header(&k), v))
        .collect();
        Ok(Self { users, teams, applied })
    }
    fn team(&self, c: &UserImportCandidate) -> Option<&str> {
        self.teams.get(&normalize_header(c.team_name.as_deref()?)).map(String::as_str)
    }
}
struct Batch {
    name: String,
    digest: String,
    parsed: ParsedUserImport,
    credentials: BTreeMap<String, Credential>,
}
impl Batch {
    async fn parse(file: Upload) -> Result<(Self, bool)> {
        let name = file
            .name
            .rsplit(['/', '\\'])
            .next()
            .unwrap_or("")
            .chars()
            .filter(|x| !x.is_control())
            .take(200)
            .collect::<String>();
        let digest = format!("{:x}", Sha256::digest(&file.data));
        let confirm = match file.form.get("action") {
            "apply" if file.form.get("fileHash") == digest => true,
            "preview" => false,
            _ => return Err(invalid("Prévisualisez le fichier et sélectionnez-le de nouveau sans le modifier.")),
        };
        let parsed = tokio::task::spawn_blocking(move || {
            match file.name.rsplit('.').next().unwrap_or("").to_ascii_lowercase().as_str() {
                "csv" | "txt" => Ok(parse_user_import_rows(&String::from_utf8_lossy(&file.data))),
                "xlsx" => {
                    let sheets =
                        crate::workbook::read(&file.name, &file.data, ReadMode::Values).map_err(planstore::domain)?;
                    Ok(parse_user_import_table(&user_import_rows_from_sheets(&sheets)))
                }
                _ => Err(invalid("Choisissez un fichier .xlsx, .csv ou .txt.")),
            }
        })
        .await
        .map_err(|_| Problem::internal())??;
        Ok((Self { name, digest, parsed, credentials: BTreeMap::new() }, confirm))
    }
    async fn apply(&self, tx: &mut PgConnection, u: &User, authority: Authority) -> Result<BTreeSet<String>> {
        let d = Directory::read(tx, u, &self.digest).await?;
        let mut created = BTreeMap::new();
        if d.applied {
            return Ok(BTreeSet::new());
        }
        let mut occupied = 0;
        for c in &self.parsed.candidates {
            if d.users.contains_key(&c.email) {
                continue;
            }
            let credential =
                self.credentials.get(&c.email).ok_or_else(|| invalid("L’annuaire a changé. Recommencez l’aperçu."))?;
            let account = NewAccount {
                email: &c.email,
                first: &c.first_name,
                last: &c.last_name,
                roles: vec![c.role.as_str().into()],
                team: d.team(c),
                ..Default::default()
            };
            match account.create(tx, &u.org, authority, credential).await {
                Ok(id) => {
                    created.insert(c.email.clone(), id);
                }
                Err(e) if e.3 == Some("identity_exists") => occupied += 1,
                Err(e) => return Err(e),
            }
        }
        if created.is_empty() && occupied == 0 {
            return Ok(BTreeSet::new());
        }
        for c in &self.parsed.candidates {
            let (Some(id), Some(manager)) = (created.get(&c.email), c.manager_email.as_ref()) else { continue };
            let Some(manager) = created.get(manager).or_else(|| d.users.get(manager)).filter(|other| *other != id)
            else {
                continue;
            };
            sqlx::query(r#"UPDATE "User" u SET "managerId"=m.id,"updatedAt"=now() FROM "User" m
               WHERE u."organizationId"=$1 AND u.id=$2 AND m.id=$3 AND m."organizationId"=$1 AND m.status='ACTIVE' AND m."deletedAt" IS NULL"#)
               .bind(&u.org).bind(id).bind(manager).execute(&mut *tx).await?;
        }
        let job = Uuid::new_v4().simple().to_string();
        sqlx::query(r#"INSERT INTO "ImportJob"(id,"organizationId",type,filename,"fileHash",status,"totalRows","validRows","createdById","completedAt")
            VALUES($1,$2,'users',$3,$4,'APPLIED',$5,$6,$7,now())"#)
            .bind(&job).bind(&u.org).bind(&self.name).bind(&self.digest).bind(self.parsed.total_rows as i32)
            .bind(self.parsed.candidates.len() as i32).bind(&u.id).execute(&mut *tx).await?;
        notify::audit(tx,&u.org,Some(&u.id),"user.import_apply","import_job",&job,json!({"filename":self.name,"fileHash":self.digest,"created":created.len(),"skippedExisting":self.parsed.candidates.len()-created.len()})).await?;
        Ok(created.into_keys().collect())
    }
    fn preview(&self, d: &Directory) -> Markup {
        let p = &self.parsed;
        let existing = p.candidates.iter().filter(|c| d.users.contains_key(&c.email)).count();
        let unknown = p.candidates.iter().filter(|c| c.team_name.is_some() && d.team(c).is_none()).count();
        let new = p.candidates.len() - existing;
        html! {h1{"Aperçu de l’import"}p{(&self.name)" · "(p.total_rows)" ligne(s) · "(existing)" déjà présent(s) · "(unknown)" équipe(s) inconnue(s)"}
          @if d.applied {p{"Ce fichier a déjà été importé."}}
          @else if !p.issues.is_empty(){h2{"Corrigez les erreurs avant d’appliquer"}ul{@for i in &p.issues{li{"Ligne "(i.row)" — "(&i.message)}}}}
          @else if new==0{p{"Aucun compte à créer."}}
          @else{p{(new)" compte(s) à créer. Les équipes inconnues resteront vides."}
            (form(Some(&self.digest)))}
          table{thead{tr{th{"Ligne"}th{"Identifiant"}th{"Personne"}th{"Rôle"}th{"Équipe"}th{"Responsable"}th{"État"}}}
           tbody{@for c in &p.candidates{tr{td{(c.row)}td{(&c.email)}td{(&c.first_name)" "(&c.last_name)}td{(c.role.as_str())}
              td{(c.team_name.as_deref().unwrap_or("—"))@if c.team_name.is_some() && d.team(c).is_none(){" (inconnue)"}}
              td{(c.manager_email.as_deref().unwrap_or("—"))}
              td{@if d.applied || d.users.contains_key(&c.email){"Ignoré"}@else{"Nouveau"}}}}}}
          a href=(PATH){"Recommencer"}
        }
    }
}
fn form(digest: Option<&str>) -> Markup {
    html! {form.form.import method="post" action=(PATH) enctype="multipart/form-data"{
        label{@if digest.is_some(){"Sélectionnez le même fichier pour confirmer"}@else{"Classeur Excel (.xlsx)"}
            input type="file" name="file" accept=".xlsx,.txt,.csv" required;}
        @if let Some(h)=digest{
            input type="hidden" name="fileHash" value=(h);
            button name="action" value="apply"{"Créer les comptes"}
        }@else{button name="action" value="preview"{"Analyser"}}
    }}
}
pub(super) async fn page(State(app): State<App>, Extension(u): Extension<Option<User>>) -> Result<Response> {
    let u = match pages::signed(u) {
        Ok(u) => u,
        Err(r) => return Ok(r.into_response()),
    };
    require(&mut *app.config.pool.acquire().await?, &u).await?;
    Ok(pages::layout(
        "Importer des utilisateurs",
        html! {
           (crate::web::pages::back_to_admin())h1{"Import utilisateurs"}
            p{"Créez des comptes en lot à partir d’un classeur Excel, avec analyse et aperçu avant application."}
           p.users-help{"Cet import crée des comptes utilisateurs à partir d’une liste de personnes au format Excel (.xlsx) ; un fichier .csv est aussi accepté. "
             "Pour reprendre les absences d’un planning Excel, utilisez l’import du planning ; aucun import ne reprend les soldes."}
           section.record.workbook.users-workbook{
               h2{"Importer des utilisateurs"}
               p{"Classeur Excel dont une feuille porte les colonnes " strong{"email"}", " strong{"prénom"}", " strong{"nom"}
                   "(et éventuellement " strong{"équipe"}", " strong{"manager"}", " strong{"rôle"} "). Un mot de passe provisoire est généré pour chaque compte créé."}
               p{"Les titres des colonnes peuvent se trouver sous quelques lignes de titre ; les autres feuilles sont ignorées. "
                   a href="/admin/import-utilisateurs/modele"{"Télécharger le modèle Excel"}}
               (form(None))
           }
        },
        true,
    ))
}
pub(super) async fn submit(
    State(app): State<App>,
    Extension(u): Extension<Option<User>>,
    m: Multipart,
) -> Result<Response> {
    let u = User::require(u)?;
    let c = &app.config;
    require(&mut *c.pool.acquire().await?, &u).await?;
    workbooks::limit(&app, &u, "user-import", 12, 60)?;
    let (mut b, confirm) = Batch::parse(Upload::extract(m, MAX).await?).await?;
    let d = Directory::read(&mut *c.pool.acquire().await?, &u, &b.digest).await?;
    if !confirm || d.applied {
        return Ok(pages::layout("Aperçu de l’import", b.preview(&d), true));
    }
    if b.parsed.candidates.is_empty() || !b.parsed.issues.is_empty() {
        return Err(invalid("Corrigez les erreurs avant de créer les comptes."));
    }
    for candidate in &b.parsed.candidates {
        if !d.users.contains_key(&candidate.email) {
            b.credentials.insert(candidate.email.clone(), Credential::prepare(c.authority).await?);
        }
    }
    let args = (u, b, c.authority);
    let created =
        store::serializable(&c.pool, &args, |tx, (u, b, authority)| Box::pin(b.apply(tx, u, *authority))).await?;
    let b = &args.1;
    Ok(pages::layout(
        "Résultat de l’import",
        html! {
            h1{"Résultat de l’import"}
            p{(created.len())" compte(s) créé(s), "(b.parsed.candidates.len()-created.len())" ignoré(s)."}
            @if !created.is_empty(){
                p{"Ces mots de passe provisoires ne seront affichés qu’une fois. Transmettez-les par un canal sécurisé."}
                table{thead{tr{th{"Identifiant"}th{"Accès provisoire"}}}tbody{@for email in created{
                    tr{td{(&email)}td{code{(&b.credentials[&email].temporary)}}}
                }}}
            }
            a href="/admin"{"Terminer"}
        },
        true,
    ))
}
