//! Lecture des fichiers reçus en mémoire. Aucun fichier temporaire n'est
//! nécessaire entre la prévisualisation et la comparaison.
use super::{fields::Fields, *};
use crate::{
    interchange::ExcelSheet,
    workbook::{self, ReadMode},
};
use axum::extract::Multipart;
use std::time::Duration;

pub(super) fn invalid(msg: &'static str) -> Problem {
    Problem::rule(StatusCode::UNPROCESSABLE_ENTITY, "excel_invalid", msg)
}
pub(super) struct Upload {
    pub data: Vec<u8>,
    pub name: String,
    pub form: Fields,
}
impl Upload {
    pub async fn extract(mut m: Multipart, max: usize) -> Result<Self> {
        let mut file = None;
        let mut fields = vec![];
        let mut left = 128 * 1024;
        let err = || invalid("Formulaire Excel invalide ou trop volumineux.");
        while let Some(field) = m.next_field().await.map_err(|_| err())? {
            let key = field.name().ok_or_else(err)?.to_owned();
            if key == "file" {
                if file.is_some() {
                    return Err(err());
                }
                let name = field.file_name().ok_or_else(err)?.to_owned();
                let bytes = field.bytes().await.map_err(|_| err())?;
                if bytes.len() > max || bytes.is_empty() {
                    return Err(Problem::rule(
                        StatusCode::UNPROCESSABLE_ENTITY,
                        "excel_file_too_large",
                        format!("Choisissez un classeur de {} Mo maximum.", max / (1024 * 1024)),
                    ));
                }
                file = Some((name, bytes.to_vec()));
            } else {
                let value = field.text().await.map_err(|_| err())?;
                if key.len() + value.len() > left || fields.len() >= 1024 {
                    return Err(err());
                }
                left -= key.len() + value.len();
                fields.push((key, value))
            }
        }
        let (name, data) = file.ok_or_else(|| invalid("Sélectionnez un fichier Excel au format .xlsx."))?;
        Ok(Self { name, data, form: Fields::from(fields) })
    }
    pub async fn sheets(self, mode: ReadMode) -> Result<(Fields, Vec<ExcelSheet>)> {
        let Self { name, data, form } = self;
        let result = tokio::task::spawn_blocking(move || workbook::read(&name, &data, mode))
            .await
            .map_err(|_| Problem::internal())?
            .map_err(planstore::domain)?;
        Ok((form, result))
    }
}
pub(super) fn limit(app: &App, u: &User, key: &str, count: u32, seconds: u64) -> Result<()> {
    app.limits.take(limit::key(key, &u.org, &u.id), count, Duration::from_secs(seconds)).map(|_| ()).map_err(|_| {
        Problem::rule(
            StatusCode::TOO_MANY_REQUESTS,
            "rate_limited",
            "Patientez avant de relancer une lecture de classeur.",
        )
    })
}
