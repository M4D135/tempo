//! Génération documentaire optionnelle, à la demande de l'exploitant.
//! Seul le client local KBZA dialogue avec le Spark.
use crate::linux::{atomic, read};
use std::{
    fs,
    os::unix::fs::DirBuilderExt,
    path::{Path, PathBuf},
    process::{Command, Stdio},
};
const USAGE: &str = "Usage · tempo specs NUMBER SLUG STATE.md [--replace] | tempo specs sequence [DIR]";
const FILE: &str = "Document absent, invalide ou non accessible.";
const FAILED: &str = "La rédaction de la spécification a échoué. Les documents existants sont conservés.";
type Result<T> = std::result::Result<T, &'static str>;
const LIST: [(&str, &str); 9] = [
    ("offboarding", "offboarding"),
    ("annulation-garde-temporelle", "annulation"),
    ("couverture-recheck-approbation", "couverture"),
    ("rappels-automatiques", "rappels"),
    ("delegations-ui", "delegations"),
    ("acquisition-eau-accrual", "accrual"),
    ("acl-decisions", "acl"),
    ("periodes-cp-configurables", "periodes-cp"),
    ("projection-jours-perdus", "projection"),
];
fn text(p: &Path) -> Result<String> {
    let data = String::from_utf8(read(p, false, 4 * 1024 * 1024)?).map_err(|_| FILE)?;
    if data.trim().is_empty() || data.contains('\0') {
        return Err(FILE);
    }
    Ok(data)
}
fn label(n: u8, slug: &str) -> Result<String> {
    if n == 0
        || n > 99
        || slug.is_empty()
        || slug.len() > 100
        || !slug.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    {
        return Err(USAGE);
    }
    Ok(format!("{n:02}-{slug}"))
}
fn generate(root: &Path, n: u8, slug: &str, state: &Path, replace: bool) -> Result<()> {
    let name = label(n, slug)?;
    let out = root.join(format!("{name}.md"));
    if out.is_symlink() || out.try_exists().map_err(|_| FILE)? && !replace {
        return Err("La spécification existe déjà. Précisez --replace pour la remplacer.");
    }
    let title = format!("# {n:02} —");
    let system = text(&root.join("_prompt_systeme.md"))?;
    let context = text(&root.join("_contexte.md"))?;
    let input = text(state)?;
    let prompt = format!(
        "{system}\n\nRédige la spécification {name} de Tempo en français au format Markdown. Commence par « {title} ». Utilise les 16 sections du contexte, uniquement les modèles et champs vérifiés et des dates civiles ISO YYYY-MM-DD. Précise l’idempotence et l’audit des actions, la motivation des décisions et les alternatives écartées. Réserve la section 16 aux décisions ouvertes de David. Ne fournis que le document.\n\n{context}\n\nÉtat vérifié du chantier\n\n{input}\n"
    );
    let home = PathBuf::from(std::env::var_os("HOME").ok_or(FILE)?);
    let dir = home.join(".local/state/tempo/specs").join(format!("{name}-{}", uuid::Uuid::new_v4().simple()));
    fs::DirBuilder::new().recursive(true).mode(0o700).create(&dir).map_err(|_| FILE)?;
    let request = dir.join("prompt.md");
    let response = dir.join("result.md");
    atomic(&request, prompt.as_bytes(), true)?;
    println!("Suivi de {name} dans {}", dir.display());
    let status = Command::new(home.join("bin/kbza"))
        .args(["ask", "--prompt-file"])
        .arg(&request)
        .args(["--max-tokens", "0", "--output"])
        .arg(&response)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map_err(|_| FAILED)?;
    if !status.success() {
        return Err(FAILED);
    }
    let data = text(&response)?;
    if !data.trim_start().starts_with(&title) {
        return Err(FAILED);
    }
    atomic(&out, data.as_bytes(), !replace)?;
    println!("{name} · {} lignes · {} mots", data.lines().count(), data.split_whitespace().count());
    Ok(())
}
pub fn run(args: &[String]) -> Result<()> {
    let root = Path::new("docs/specs");
    match args {
        [k, rest @ ..] if k == "sequence" && rest.len() <= 1 => {
            let dir = rest.first().map_or_else(std::env::temp_dir, PathBuf::from);
            for (i, (slug, base)) in LIST.into_iter().enumerate() {
                let n = i as u8 + 2;
                let file = root.join(format!("{}.md", label(n, slug)?));
                if file.is_symlink() {
                    return Err(FILE);
                }
                if file.try_exists().map_err(|_| FILE)? && file.metadata().map_err(|_| FILE)?.len() > 0 {
                    continue;
                }
                generate(root, n, slug, &dir.join(format!("etat-{n:02}-{base}.md")), file.exists())?;
            }
            Ok(())
        }
        [n, slug, path, opts @ ..] if opts.is_empty() || opts == ["--replace"] => {
            generate(root, n.parse().map_err(|_| USAGE)?, slug, Path::new(path), !opts.is_empty())
        }
        _ => Err(USAGE),
    }
}
#[test]
fn restrict_names() {
    assert_eq!(label(8, "acl-decisions").unwrap(), "08-acl-decisions");
    for input in ["", "../doc", "/tmp/state", "old.md", "two\nlines"] {
        assert!(label(1, input).is_err());
    }
    assert!(label(0, "ok").is_err());
}
