//! Les dates civiles ne passent jamais par un fuseau. Un TIMESTAMP de Tempo
//! est déjà normalisé en UTC et reste sans décalage sur le fil PostgreSQL.
use chrono::{Duration, NaiveDate, NaiveDateTime};
use sqlx::{
    Decode, Encode, Postgres, Row, Type,
    encode::IsNull,
    error::BoxDynError,
    postgres::{PgArgumentBuffer, PgRow, PgTypeInfo, PgValueFormat, PgValueRef},
};

#[derive(Debug, Copy, Clone, PartialEq, Eq)]
pub(super) struct PgCivil<T>(pub T);

const EPOCH: NaiveDate = NaiveDate::from_ymd_opt(2000, 1, 1).unwrap();
const MIDNIGHT: NaiveDateTime = EPOCH.and_hms_opt(0, 0, 0).unwrap();
const RANGE: &str = "Date PostgreSQL hors limites";

impl Type<Postgres> for PgCivil<NaiveDate> {
    fn type_info() -> PgTypeInfo {
        PgTypeInfo::with_name("date")
    }
}

impl Type<Postgres> for PgCivil<NaiveDateTime> {
    fn type_info() -> PgTypeInfo {
        PgTypeInfo::with_name("timestamp")
    }
}

impl Encode<'_, Postgres> for PgCivil<NaiveDate> {
    fn encode_by_ref(&self, out: &mut PgArgumentBuffer) -> Result<IsNull, BoxDynError> {
        let days = i32::try_from((self.0 - EPOCH).num_days())?;
        Encode::<Postgres>::encode(days, out)
    }
}

impl Encode<'_, Postgres> for PgCivil<NaiveDateTime> {
    fn encode_by_ref(&self, out: &mut PgArgumentBuffer) -> Result<IsNull, BoxDynError> {
        let micros = (self.0 - MIDNIGHT).num_microseconds().ok_or(RANGE)?;
        Encode::<Postgres>::encode(micros, out)
    }
}

impl Decode<'_, Postgres> for PgCivil<NaiveDate> {
    fn decode(value: PgValueRef<'_>) -> Result<Self, BoxDynError> {
        let date = match value.format() {
            PgValueFormat::Binary => {
                let days: i32 = Decode::<Postgres>::decode(value)?;
                EPOCH.checked_add_signed(Duration::days(days.into())).ok_or(RANGE)?
            }
            PgValueFormat::Text => value.as_str()?.parse()?,
        };
        Ok(Self(date))
    }
}

impl Decode<'_, Postgres> for PgCivil<NaiveDateTime> {
    fn decode(value: PgValueRef<'_>) -> Result<Self, BoxDynError> {
        let stamp = match value.format() {
            PgValueFormat::Binary => {
                let micros: i64 = Decode::<Postgres>::decode(value)?;
                MIDNIGHT.checked_add_signed(Duration::microseconds(micros)).ok_or(RANGE)?
            }
            PgValueFormat::Text => NaiveDateTime::parse_from_str(value.as_str()?, "%Y-%m-%d %H:%M:%S%.f")?,
        };
        Ok(Self(stamp))
    }
}

pub(super) trait CivilRow {
    fn civil<T>(&self, name: &str) -> Result<T, sqlx::Error>
    where
        PgCivil<T>: Type<Postgres> + for<'r> Decode<'r, Postgres>;
    fn optional_civil<T>(&self, name: &str) -> Result<Option<T>, sqlx::Error>
    where
        PgCivil<T>: Type<Postgres> + for<'r> Decode<'r, Postgres>;
}

impl CivilRow for PgRow {
    fn civil<T>(&self, name: &str) -> Result<T, sqlx::Error>
    where
        PgCivil<T>: Type<Postgres> + for<'r> Decode<'r, Postgres>,
    {
        Ok(self.try_get::<PgCivil<T>, _>(name)?.0)
    }

    fn optional_civil<T>(&self, name: &str) -> Result<Option<T>, sqlx::Error>
    where
        PgCivil<T>: Type<Postgres> + for<'r> Decode<'r, Postgres>,
    {
        Ok(self.try_get::<Option<PgCivil<T>>, _>(name)?.map(|v| v.0))
    }
}

#[tokio::test]
#[ignore = "Base jetable locale migrée"]
async fn postgres_civil_dates_and_microseconds() -> Result<(), sqlx::Error> {
    let c = super::Config::load().expect("base jetable");
    assert_eq!(c.environment, "dev");
    let target = c.reset.target.as_ref().expect("base de test");
    assert!(target.database_name.ends_with("_test") && target.host == "127.0.0.1");
    for (date, at) in [
        ("1900-02-28", "23:59:59.999999"),
        ("1999-12-31", "23:59:59.999999"),
        ("2000-01-01", "00:00:00.000000"),
        ("2000-02-29", "12:00:00.123456"),
        ("2031-10-26", "02:30:00.001000"),
        ("9999-12-31", "23:59:59.999999"),
    ] {
        let d: NaiveDate = date.parse().unwrap();
        let ts: NaiveDateTime = format!("{date}T{at}").parse().unwrap();
        let row = sqlx::query("SELECT $1::date d, $2::timestamp t, $3::date missing, to_char($2,'YYYY-MM-DD HH24:MI:SS.US') rendered, $1::text AS day_text")
            .bind(PgCivil(d)).bind(PgCivil(ts)).bind(None::<PgCivil<NaiveDate>>)
            .fetch_one(&c.pool).await?;
        assert_eq!(row.civil::<NaiveDate>("d")?, d);
        assert_eq!(row.optional_civil::<NaiveDateTime>("t")?, Some(ts));
        assert_eq!(row.optional_civil::<NaiveDate>("missing")?, None);
        assert_eq!(row.try_get::<String, _>("rendered")?, format!("{date} {at}"));
        assert_eq!(row.try_get::<String, _>("day_text")?, date);
        assert!(row.civil::<NaiveDate>("t").is_err());
    }
    let extremes = sqlx::query("SELECT '-infinity'::date d, 'infinity'::timestamp t").fetch_one(&c.pool).await?;
    assert!(extremes.civil::<NaiveDate>("d").is_err());
    assert!(extremes.civil::<NaiveDateTime>("t").is_err());
    Ok(())
}
