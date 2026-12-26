//! Champs HTML répétés, notamment les listes de cases à cocher.
use super::*;
use std::collections::BTreeSet;
#[derive(serde::Deserialize)]
#[serde(transparent)]
pub(super) struct Fields(Vec<(String, String)>);
impl Fields {
    pub fn all(&self, name: &str) -> Vec<&str> {
        self.0.iter().filter(|(k, _)| k == name).map(|p| p.1.trim()).collect()
    }
    pub fn ids(&self, name: &str) -> Vec<String> {
        self.all(name)
            .into_iter()
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect()
    }
    pub fn raw(&self, name: &str) -> Option<&str> {
        self.0.iter().find(|p| p.0 == name).map(|p| p.1.as_str())
    }
    pub fn get(&self, name: &str) -> &str {
        self.raw(name).unwrap_or_default().trim()
    }
    pub fn enabled(&self, name: &str) -> bool {
        matches!(self.get(name), "on" | "true" | "1")
    }
    pub fn text(&self, name: &str, max: usize, required: bool) -> Result<&str> {
        let s = self.get(name);
        if (required && s.is_empty()) || s.encode_utf16().count() > max || s.contains('\0') {
            return Err(Problem::rule(
                StatusCode::UNPROCESSABLE_ENTITY,
                "invalid_input",
                format!("Vérifiez le champ « {name} »."),
            ));
        }
        Ok(s)
    }
    pub fn number(&self, name: &str, min: i32, max: i32) -> Result<i32> {
        self.get(name).parse().ok().filter(|n| (min..=max).contains(n)).ok_or_else(|| {
            Problem::rule(
                StatusCode::UNPROCESSABLE_ENTITY,
                "invalid_number",
                format!("La valeur de « {name} » doit être comprise entre {min} et {max}."),
            )
        })
    }
}

impl From<Vec<(String, String)>> for Fields {
    fn from(values: Vec<(String, String)>) -> Self {
        Self(values)
    }
}
