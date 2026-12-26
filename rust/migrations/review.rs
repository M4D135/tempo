//! Vérification avant bascule. On raisonne par clause ALTER pour éviter de
//! prendre le DEFAULT de la colonne voisine ou le NOT NULL d'un CHECK.
use std::{collections::BTreeSet, fs, path::Path};
fn unsafe_clause(s: &str) -> bool {
    let words = s.split_ascii_whitespace().collect::<Vec<_>>();
    let contains = |needle: &[&str]| words.windows(needle.len()).any(|w| w == needle);
    for (i, &word) in words.iter().enumerate() {
        if word == "RENAME"
            || word == "SET" && words[i + 1..].starts_with(&["NOT", "NULL"])
            || word == "DROP"
                && !words[i + 1..].starts_with(&["DEFAULT"])
                && !words[i + 1..].starts_with(&["NOT", "NULL"])
        {
            return true;
        }
    }
    words.iter().enumerate().any(|(i, w)| {
        *w == "ADD" && !matches!(words.get(i + 1), Some(&"CHECK" | &"CONSTRAINT" | &"FOREIGN" | &"UNIQUE" | &"PRIMARY"))
    }) && contains(&["NOT", "NULL"])
        && !words.contains(&"DEFAULT")
}
pub(crate) fn destructive(sql: &str) -> bool {
    let mut chars = sql.chars().peekable();
    let mut words = String::new();
    let mut depth = 0u32;
    let mut alter = false;
    while let Some(c) = chars.next() {
        match c {
            '-' if chars.next_if_eq(&'-').is_some() => {
                let comment = chars.by_ref().take_while(|c| *c != '\n').collect::<String>();
                if comment
                    .trim_start()
                    .strip_prefix("tempo:migration-destructive")
                    .is_some_and(|s| s.starts_with(char::is_whitespace) && !s.trim().is_empty())
                {
                    return false;
                }
                words.push(' ');
            }
            '/' if chars.next_if_eq(&'*').is_some() => {
                let mut n = 1;
                while let Some(ch) = chars.next() {
                    if ch == '/' && chars.next_if_eq(&'*').is_some() {
                        n += 1;
                    } else if ch == '*' && chars.next_if_eq(&'/').is_some() {
                        n -= 1;
                        if n == 0 {
                            break;
                        }
                    }
                }
                if n > 0 {
                    return true;
                }
                words.push(' ');
            }
            '\'' | '"' => {
                while let Some(ch) = chars.next() {
                    if ch == c && chars.next_if_eq(&c).is_none() {
                        break;
                    }
                }
                words.push_str(" Q ");
            }
            '(' => {
                depth += 1;
                words.push(' ');
            }
            ')' => depth = depth.saturating_sub(1),
            _ if depth != 0 => (),
            ',' | ';' => {
                if c == ',' && words.split_whitespace().collect::<Vec<_>>().windows(2).any(|w| w == ["ALTER", "TABLE"])
                {
                    alter = true
                }
                if unsafe_clause(&words) {
                    return true;
                }
                if c == ';' {
                    alter = false;
                }
                words.clear();
                if alter {
                    words.push_str("ALTER TABLE ");
                }
            }
            _ if c.is_alphanumeric() || c == '_' => words.push(c.to_ascii_uppercase()),
            _ => words.push(' '),
        }
    }
    unsafe_clause(&words)
}
fn review(dir: &Path, applied: &BTreeSet<&str>) -> std::io::Result<Vec<String>> {
    let mut issues = Vec::new();
    for entry in dir.read_dir()? {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().into_owned();
        let file = entry.path().join("migration.sql");
        if !applied.contains(name.as_str())
            && entry.path().is_dir()
            && file.try_exists()?
            && destructive(&fs::read_to_string(file)?)
        {
            issues.push(name);
        }
    }
    issues.sort();
    Ok(issues)
}
pub fn check(args: &[String]) -> Result<(), &'static str> {
    let usage = "Indiquez --applied fichier et, si nécessaire, --dir dossier.";
    let mut file = None;
    let mut dir = None;
    for pair in args.chunks(2) {
        let [key, value] = pair else { return Err(usage) };
        match key.as_str() {
            "--applied" if file.is_none() => file = Some(value),
            "--dir" if dir.is_none() => dir = Some(value.as_str()),
            _ => return Err(usage),
        }
    }
    let raw = fs::read_to_string(file.ok_or(usage)?).map_err(|_| "Liste des migrations indisponible.")?;
    let issues = review(Path::new(dir.unwrap_or("prisma/migrations")), &raw.lines().map(str::trim).collect())
        .map_err(|_| "Migrations illisibles.")?;
    if !issues.is_empty() {
        for name in issues {
            eprintln!("Migration à examiner · {name}");
        }
        return Err("Migration non additive sans décision explicite.");
    }
    println!("Les nouvelles migrations ont passé le contrôle de compatibilité.");
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn separate_checks_defaults_literals_and_comments() {
        for clause in [
            "DROP COLUMN x",
            "RENAME COLUMN x TO y",
            "ALTER COLUMN b SET NOT NULL",
            "ADD COLUMN x TEXT NOT NULL",
            "ADD COLUMN a TEXT NOT NULL, ADD COLUMN c TEXT DEFAULT 'x'",
            "ADD COLUMN b TEXT NOT NULL CHECK (b <> 'DEFAULT')",
            "ADD COLUMN b TEXT, ALTER COLUMN c SET NOT NULL",
            "ADD COLUMN b TEXT DEFAULT 'a;b', DROP COLUMN c",
        ] {
            assert!(destructive(&format!("ALTER TABLE t {clause};")), "{clause}");
        }
        for clause in [
            "ADD COLUMN b TEXT NOT NULL DEFAULT 'x'",
            "ALTER COLUMN c DROP NOT NULL",
            "ALTER COLUMN d DROP DEFAULT",
            "ADD COLUMN b NUMERIC(8,2) NOT NULL DEFAULT 0, ADD COLUMN c TEXT",
            "ADD COLUMN b TEXT CHECK (b IS NOT NULL OR true)",
            "ADD COLUMN reason TEXT, ADD COLUMN at TIMESTAMP(3), ADD CONSTRAINT valid CHECK ((reason IS NULL AND at IS NULL) OR (reason IS NOT NULL AND at IS NOT NULL))",
        ] {
            assert!(!destructive(&format!("ALTER TABLE t {clause};")), "{clause}");
        }
        assert!(!destructive("-- DROP TABLE t;\nCREATE INDEX i ON t(b)"));
        assert!(!destructive("-- tempo:migration-destructive décision documentée\nDROP TABLE t;"));
        assert!(destructive("-- tempo:migration-destructive  \nDROP TABLE t;"));
        assert!(destructive("SELECT '-- tempo:migration-destructive oui'; DROP TABLE t;"));
    }
    #[test]
    fn historical_additive_scripts() {
        for (name, sql) in super::super::SCRIPTS {
            if [
                "20261004210000_shift_swap_invalidation",
                "20261002100000_balance_carryover_out",
                "20261002100100_retention_operations_attendance_indexes",
                "20261003120000_strip_sso_from_period_audit",
                "20261003130000_attendance_correction_withdrawn",
                "20261003140000_shift_handover_withdrawal",
            ]
            .contains(name)
            {
                assert!(!destructive(sql), "{name}");
            }
        }
    }
}
