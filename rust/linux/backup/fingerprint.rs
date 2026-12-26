//! Les lignes JSON ne quittent jamais le tampon du lecteur. Seuls le nom
//! de la table, le nombre de lignes et le condensat sont enregistrés.
use super::*;
use sha2::{Digest, Sha256};
use std::io::BufRead;
const BAD: &str = "Flux de contrôle de sauvegarde incomplet ou invalide.";
const PREFIX: &str = "@tempo-backup-v1:";
#[derive(Default)]
struct Stream {
    table: Option<Sha256>,
    name: String,
    count: u64,
    fingerprints: String,
    migrations: String,
    history: bool,
    done: bool,
}
impl Stream {
    fn control(&mut self, bytes: &[u8]) -> Result<()> {
        let text = std::str::from_utf8(bytes).map_err(|_| BAD)?;
        if let Some(cmd) = text.strip_prefix(PREFIX) {
            if let Some(name) = cmd.strip_prefix("table:") {
                if self.history
                    || self.table.is_some()
                    || name <= self.name.as_str()
                    || !name
                        .bytes()
                        .enumerate()
                        .all(|(i, c)| c == b'_' || c.is_ascii_alphabetic() || i > 0 && c.is_ascii_digit())
                {
                    return Err(BAD);
                }
                self.name = name.to_owned();
                self.table = Some(Sha256::new());
                self.count = 0;
            } else if let Some(name) = cmd.strip_prefix("end:") {
                if name != self.name {
                    return Err(BAD);
                }
                let h = self.table.take().ok_or(BAD)?.finalize();
                self.fingerprints.push_str(&format!("{name}\t{}\t{h:x}\n", self.count));
            } else if cmd == "migrations" && !self.history && self.table.is_none() && !self.fingerprints.is_empty() {
                self.history = true;
            } else if cmd == "complete" && self.history && !self.migrations.is_empty() {
                self.done = true;
            } else {
                return Err(BAD);
            }
        } else {
            let parts = text.split('|').collect::<Vec<_>>();
            let [name, sha, a, b, n] = parts.as_slice() else { return Err(BAD) };
            if !self.history
                || name.is_empty()
                || !name.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
                || !crate::setup::is_setup_code_hash(sha)
                || ![a, b].iter().all(|v| matches!(**v, "t" | "f"))
                || n.is_empty()
                || !n.bytes().all(|c| c.is_ascii_digit())
            {
                return Err(BAD);
            }
            self.migrations.push_str(text);
            self.migrations.push('\n');
        }
        Ok(())
    }
}
fn consume(mut input: impl BufRead) -> Result<Stream> {
    let mut s = Stream::default();
    let mut line = vec![];
    let mut row = false;
    loop {
        let buf = input.fill_buf().map_err(|_| BAD)?;
        if buf.is_empty() {
            break;
        }
        if s.done {
            return Err(BAD);
        }
        if line.is_empty() && s.table.is_some() && buf[0] == b'{' {
            row = true;
        }
        let pos = buf.iter().position(|b| *b == b'\n');
        let end = pos.map_or(buf.len(), |i| i + 1);
        if row {
            s.table.as_mut().ok_or(BAD)?.update(&buf[..end]);
            if pos.is_some() {
                s.count = s.count.checked_add(1).ok_or(BAD)?;
                row = false;
            }
        } else {
            line.extend_from_slice(&buf[..pos.unwrap_or(end)]);
            if line.len() > 4096 {
                return Err(BAD);
            }
            if pos.is_some() {
                s.control(&line)?;
                line.clear();
            }
        }
        input.consume(end);
    }
    if !s.done || row || !line.is_empty() {
        return Err(BAD);
    }
    Ok(s)
}
pub(super) fn write(prefix: &str) -> Result<()> {
    from_reader(prefix, std::io::stdin().lock())
}
pub(in crate::linux) fn from_reader(prefix: &str, source: impl BufRead) -> Result<()> {
    if prefix.is_empty() {
        return Err(BAD);
    }
    let s = consume(source)?;
    let first = format!("{prefix}.fingerprints.tsv");
    let second = format!("{prefix}.migrations.tsv");
    atomic(Path::new(&first), s.fingerprints.as_bytes(), true)?;
    if let Err(e) = atomic(Path::new(&second), s.migrations.as_bytes(), true) {
        let _ = fs::remove_file(first);
        return Err(e);
    }
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn large_rows_and_fragmented_boundaries() {
        let row = format!("{{\"demo\":\"{}\"}}\n", "é".repeat(50_000));
        let stream = format!(
            "{PREFIX}table:Person\n{row}{PREFIX}end:Person\n{PREFIX}migrations\n2026_sample|{}|t|f|1\n{PREFIX}complete\n",
            "a".repeat(64)
        );
        for n in [1, 13, 1024, 65_536] {
            let r = consume(std::io::BufReader::with_capacity(n, stream.as_bytes())).unwrap();
            assert!(r.fingerprints == format!("Person\t1\t{:x}\n", Sha256::digest(row.as_bytes())));
            assert_eq!(r.migrations.lines().count(), 1);
        }
        for bad in [
            stream.trim().to_owned(),
            stream.replace("end:Person", "end:Wrong"),
            format!("{stream}\n"),
            stream.replace("table:Person", "table:1"),
            stream.replace("|t|f|", "|x|f|"),
        ] {
            assert!(consume(bad.as_bytes()).is_err())
        }
    }
}
