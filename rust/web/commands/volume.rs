//! Mesure des lectures sur des données synthétiques, sans serveur HTTP.
use super::*;
use chrono::{Days, NaiveDate};
use std::time::Instant;
mod fixtures;

const PREFIX: &str = "synthetic-volume-";
const WINDOW: usize = 42;
const MARK: &str = "tempo-volume-v1";
struct Size {
    people: usize,
    teams: usize,
    requests: usize,
}
enum Mode<'a> {
    Purge(&'a str),
    Measure { scenario: &'a str, size: Size, repetitions: usize, concurrency: usize, keep: bool },
}
fn parse(args: &[String]) -> Result<Mode<'_>> {
    let opts = Options::parse(args, &["--scenario", "--purge", "--repetitions", "--concurrency"], &["--keep"])?;
    if let Some(slug) = opts.get("--purge") {
        let suffix = slug.strip_prefix(PREFIX).ok_or_else(invalid)?;
        if args.len() != 2
            || !(1..=80).contains(&suffix.len())
            || !suffix.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        {
            return Err(invalid());
        }
        return Ok(Mode::Purge(slug));
    }
    let scenario = opts.require("--scenario")?;
    let size = match scenario {
        "small" => Size { people: 25, teams: 5, requests: 1000 },
        "large" => Size { people: 250, teams: 25, requests: 10000 },
        _ => return Err(invalid()),
    };
    let reps = opts.get("--repetitions").unwrap_or("7");
    if reps.len() > 3 || !reps.bytes().all(|b| b.is_ascii_digit()) {
        return Err(invalid());
    }
    let repetitions = reps.parse::<usize>().ok().filter(|v| (7..=200).contains(v)).ok_or_else(invalid)?;
    let concurrency = match opts.get("--concurrency").unwrap_or("1") {
        "1" => 1,
        "3" => 3,
        _ => return Err(invalid()),
    };
    Ok(Mode::Measure { scenario, size, repetitions, concurrency, keep: opts.has("--keep") })
}
struct Data {
    manager: User,
    users: Vec<String>,
    teams: Vec<String>,
    start: NaiveDate,
    end: NaiveDate,
    period: NaiveDate,
    counts: Value,
}
struct Sample {
    op: &'static str,
    elapsed: f64,
    size: usize,
}
fn aggregate(samples: &[Sample]) -> Value {
    let mut groups = BTreeMap::<_, Vec<&Sample>>::new();
    for s in samples {
        groups.entry(s.op).or_default().push(s)
    }
    let mut result = json!({});
    for (name, mut group) in groups {
        group.sort_by(|a, b| a.elapsed.total_cmp(&b.elapsed));
        let percentile = |pct: usize| (group[(pct * group.len()).div_ceil(100) - 1].elapsed * 100.).round() / 100.;
        result[name] = json!({"calls":group.len(),"medianMs":percentile(50),"p95Ms":percentile(95),"maxMs":percentile(100),
            "minResultSize":group.iter().map(|s|s.size).min(),"maxResultSize":group.iter().map(|s|s.size).max()});
    }
    result
}
async fn pass(c: &Config, d: &Data, concurrency: usize) -> Result<Vec<Sample>> {
    let next = std::sync::atomic::AtomicUsize::new(0);
    let worker = || async {
        let mut results = vec![];
        loop {
            let i = next.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            let start = Instant::now();
            let (op, size) = if let Some(team) = d.teams.get(i) {
                let n = schedule::measure(&c.pool, &d.manager, team, d.start, d.end).await?;
                if n != d.users.len() / d.teams.len() * WINDOW {
                    return Err(invalid());
                }
                ("getTeamPlanningWorkspace", n)
            } else if let Some(id) = d.users.get(i - d.teams.len()) {
                let balances = api::balances_for(c, &d.manager, id, d.period).await?;
                if balances.len() != 1 || balances[0].summary.available != 23.5 {
                    return Err(invalid());
                }
                ("getBalances", balances.len())
            } else {
                break;
            };
            results.push(Sample { op, size, elapsed: start.elapsed().as_secs_f64() * 1000. });
        }
        Ok(results)
    };
    if concurrency == 1 {
        return worker().await;
    }
    let (mut a, b, c) = tokio::try_join!(worker(), worker(), worker())?;
    a.extend(b);
    a.extend(c);
    Ok(a)
}

pub(super) async fn run(c: &Config, args: &[String]) -> Result<Value> {
    let mode = parse(args)?;
    if c.environment != "dev" {
        return Err(invalid());
    }
    confirm_target(c, "").await?;
    let db = sqlx::query_scalar::<_, String>("SELECT current_database()::text").fetch_one(&c.pool).await?;
    if !db.ends_with("_test") {
        return Err(invalid());
    }
    let (scenario, size, repetitions, concurrency, keep) = match mode {
        Mode::Purge(slug) => {
            fixtures::purge(c, slug).await?;
            return Ok(json!({"purged":slug}));
        }
        Mode::Measure { scenario, size, repetitions, concurrency, keep } => {
            (scenario, size, repetitions, concurrency, keep)
        }
    };
    let slug = format!("{PREFIX}{scenario}-{}", Uuid::new_v4().simple());
    let start = Instant::now();
    let d = fixtures::make(c, scenario, &size, &slug).await?;
    let build = start.elapsed().as_millis();
    eprintln!("Organisation synthétique {slug} · suppression manuelle possible avec --purge {slug}.");
    pass(c, &d, concurrency).await?;
    let mut samples = Vec::new();
    let start = Instant::now();
    for _ in 0..repetitions {
        samples.extend(pass(c, &d, concurrency).await?)
    }
    let measured = start.elapsed().as_millis();
    let version = sqlx::query_scalar::<_, String>("SHOW server_version").fetch_one(&c.pool).await?;
    let commit = env("GIT_COMMIT");
    let commit = if (7..=64).contains(&commit.len()) && commit.bytes().all(|d| d.is_ascii_hexdigit()) {
        &commit
    } else {
        "non renseigné"
    };
    if !keep {
        fixtures::purge(c, &slug).await?
    }
    Ok(json!({"kind":"tempo-volume-benchmark","generatedAt":Utc::now(),"retained":keep.then_some(slug),
        "environment":{"tempo":env!("CARGO_PKG_VERSION"),"postgres":format!("PostgreSQL {}",version.split(' ').next().unwrap_or_default()),"database":db,"gitCommit":commit},
        "scenario":{"name":scenario,"users":size.people,"teams":size.teams,"requests":size.requests,"windowDays":WINDOW,"leavePeriod":{"startMonth":4,"startDay":1}},
        "fixtures":d.counts,"measurement":{"warmupPasses":1,"repetitions":repetitions,"concurrency":concurrency,"fixtureBuildMs":build,"measuredWallMs":measured},
        "operations":aggregate(&samples),"limits":["Données synthétiques, sans personne réelle","Lectures en processus, sans réseau ni rendu de page","Valable pour ce matériel et ces scénarios seulement"]}))
}

#[cfg(test)]
mod tests {
    use super::*;
    fn args(line: &str) -> Vec<String> {
        line.split_whitespace().map(str::to_string).collect()
    }
    #[test]
    fn exact_scenarios_and_purge_disjoint() {
        assert!(matches!(
            parse(&args("--scenario small")),
            Ok(Mode::Measure { scenario: "small", repetitions: 7, concurrency: 1, keep: false, .. })
        ));
        assert!(matches!(
            parse(&args("--keep --concurrency 3 --scenario large --repetitions 12")),
            Ok(Mode::Measure { scenario: "large", repetitions: 12, concurrency: 3, keep: true, .. })
        ));
        assert!(matches!(
            parse(&args("--purge synthetic-volume-small-abc123")),
            Ok(Mode::Purge("synthetic-volume-small-abc123"))
        ));
        for s in [
            "",
            "--scenario",
            "--scenario huge",
            "--scenario small --scenario large",
            "--scenario small --repetitions 6",
            "--scenario small --repetitions 1e3",
            "--scenario small --concurrency 2",
            "--scenario small --concurrency 30",
            "--scenario small --purge synthetic-volume-x",
            "--purge une-vraie-organisation",
            "--purge synthetic-volume-x --keep",
            "--scenario small --force",
            "small",
            "--scenario large --repetitions 201",
            "--purge synthetic-volume-../x",
        ] {
            assert!(parse(&args(s)).is_err(), "{s}");
        }
    }
    #[test]
    fn nearest_rank_by_operation() {
        let mut data =
            (1..=20).rev().map(|n| Sample { op: "a", elapsed: n as f64 + 0.004, size: n }).collect::<Vec<_>>();
        data.push(Sample { op: "b", elapsed: 42., size: 1 });
        assert_eq!(
            aggregate(&data),
            json!({
              "a":{"calls":20,"medianMs":10.,"p95Ms":19.,"maxMs":20.,"minResultSize":1,"maxResultSize":20},
              "b":{"calls":1,"medianMs":42.,"p95Ms":42.,"maxMs":42.,"minResultSize":1,"maxResultSize":1}
            })
        );
        assert_eq!(aggregate(&[]), json!({}));
    }
}
