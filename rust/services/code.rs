//! Saisie uniquement sur un terminal, empreinte uniquement dans un tube
//! ou un fichier choisi par l'opérateur. Aucun code n'est journalisé.
use super::*;
use crate::setup;
use rustix::termios::{LocalModes, OptionalActions, Termios, tcgetattr, tcsetattr};
use std::io::{self, IsTerminal, Read, Write};

struct Terminal(Termios);
impl Drop for Terminal {
    fn drop(&mut self) {
        let _ = tcsetattr(io::stdin(), OptionalActions::Flush, &self.0);
    }
}
const ABORT: &str = "Saisie annulée.";
fn read(prompt: &str) -> Result<String> {
    eprint!("{prompt} ");
    io::stderr().flush().map_err(|_| ABORT)?;
    let mut bytes = Vec::new();
    for b in io::stdin().lock().bytes().take(setup::SETUP_CODE_INPUT_MAX + 1) {
        let b = b.map_err(|_| ABORT)?;
        match b {
            b'\n' | b'\r' => {
                eprintln!();
                return String::from_utf8(bytes).map_err(|_| ABORT);
            }
            b if b.is_ascii_alphanumeric() || matches!(b, b' ' | b'-') => bytes.push(b),
            _ => return Err(ABORT),
        }
    }
    Err(ABORT)
}
pub(super) fn fingerprint() -> Result<()> {
    if !io::stdin().is_terminal() || io::stdout().is_terminal() {
        return Err("Saisie au terminal et sortie redirigée vers le coffre requises.");
    }
    let original = Terminal(tcgetattr(io::stdin()).map_err(|_| ABORT)?);
    let mut options = original.0.clone();
    options.local_modes.remove(LocalModes::ECHO | LocalModes::ECHONL | LocalModes::ISIG | LocalModes::ICANON);
    tcsetattr(io::stdin(), OptionalActions::Flush, &options).map_err(|_| ABORT)?;
    let first = read("Code à huit symboles, saisie masquée")?;
    let second = read("Confirmez le code")?;
    drop(original);
    if first != second
        || setup::normalize_setup_code(&first).len() != setup::SETUP_CODE_LENGTH
        || !setup::is_well_formed_setup_code(&first)
    {
        return Err("Code invalide ou différent.");
    }
    io::stdout().write_all(setup::hash_setup_code(&first).as_bytes()).map_err(|_| ABORT)
}
