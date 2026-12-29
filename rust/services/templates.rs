//! Les documents JSON sont du YAML 1.2 valide. Le préfixe de document
//! force le lecteur de Kubernetes à traiter les fichiers multi-ressources.
use super::*;
use crate::jobs::{JobCadence, job_name_str};
use serde_json::{Value, json};
use std::collections::BTreeMap;
pub(super) type Files = BTreeMap<String, String>;
const DB: &str = "DATABASE_URL";
const OP: &str = "TEMPO_OPERATOR_URL";
const HASH: &str = "TEMPO_FIRST_RUN_CODE_HASH";
const SMTP: [&str; 6] = ["SMTP_HOST", "SMTP_PORT", "SMTP_SECURE", "SMTP_USER", "SMTP_PASS", "MAIL_FROM"];
const WEB: &str = "tempo-web";

fn config() -> Value {
    json!({
        "TEMPO_ENV":"@ENV@", "HOME":"/home/tempo", "PORT":"3000", "HOSTNAME_TEMPO":"0.0.0.0",
        "APP_BASE_URL":"https://@HOTE@", "UPLOADS_DIR":"/app/uploads", "SESSION_COOKIE_NAME":"tempo_@ENV@_session",
        "SESSION_TTL_HOURS":"168","LOG_LEVEL":"info","TEMPO_IDENTITY_AUTHORITY":"local",
        "TEMPO_IDENTITY_AUTHORITY_HOST":"0","TEMPO_RESET_ENABLED":"0","API_RATE_LIMIT_MAX":"300","API_RATE_LIMIT_WINDOW_MS":"60000"
    })
}
fn keys(mode: &str) -> Vec<&'static str> {
    match mode {
        "migration" => vec![OP],
        "initialisation" => vec![DB, HASH],
        _ => [DB, "SSO_SECRET_KEY", "MAIL_ACTION_SECRET"].into_iter().chain(SMTP).collect(),
    }
}
fn command(mode: &str) -> Value {
    match mode {
        "migration" | "initialisation" | "web" => json!(["/app/tempo", "services", mode]),
        "planificateur" => json!(["/app/tempo", "services", "scheduler"]),
        _ => json!(["/app/tempo", "services", "task", mode]),
    }
}
fn pod(mode: &str) -> Value {
    let web = mode == "web";
    let env = keys(mode)
        .into_iter()
        .map(|name| {
            let secret = match name {
                OP => "tempo-migration",
                HASH => "tempo-initialisation",
                _ if SMTP.contains(&name) => "tempo-smtp",
                _ => "tempo-app",
            };
            let mut key = json!({"name":secret,"key":name});
            if secret == "tempo-smtp" {
                key["optional"] = json!(true);
            }
            json!({"name":name,"valueFrom":{"secretKeyRef":key}})
        })
        .collect::<Vec<_>>();
    let mut cont = json!({
        "name":"tempo","image":"@IMAGE@","imagePullPolicy":"IfNotPresent","command":command(mode),
        "securityContext":{"allowPrivilegeEscalation":false,"capabilities":{"drop":["ALL"]}},
        "envFrom":[{"configMapRef":{"name":"tempo-config"}}],"env":env,
        "resources":{"requests":{"cpu":"100m","memory":"256Mi"},"limits":{"memory":"1Gi"}}
    });
    let mut spec = json!({
        "automountServiceAccountToken":false,"enableServiceLinks":false,
        "nodeSelector":{"kubernetes.io/os":"linux","kubernetes.io/arch":"amd64"},
        "securityContext":{"runAsNonRoot":true,"runAsUser":1001,"runAsGroup":1001,"fsGroup":1001,"seccompProfile":{"type":"RuntimeDefault"}},
        "restartPolicy":if web{"Always"}else{"Never"}
    });
    if web {
        cont["ports"] = json!([{"name":"http","containerPort":3000}]);
        cont["startupProbe"] = json!({"tcpSocket":{"port":"http"},"periodSeconds":5,"failureThreshold":36});
        cont["livenessProbe"] = json!({"tcpSocket":{"port":"http"},"periodSeconds":20,"failureThreshold":3});
        cont["readinessProbe"] =
            json!({"httpGet":{"path":"/api/health","port":"http"},"periodSeconds":10,"timeoutSeconds":5});
        cont["volumeMounts"] = json!([{"name":"uploads","mountPath":"/app/uploads"}]);
        spec["volumes"] = json!([{"name":"uploads","persistentVolumeClaim":{"claimName":"tempo-uploads"}}]);
    }
    spec["containers"] = json!([cont]);
    json!({"metadata":{"labels":{"app":format!("tempo-{mode}")}},"spec":spec})
}
fn job(mode: &str, seconds: u64) -> Value {
    json!({"backoffLimit":0,"activeDeadlineSeconds":seconds,"template":pod(mode)})
}
fn resource(version: &str, kind: &str, name: &str, spec: Value) -> Value {
    json!({"apiVersion":version,"kind":kind,"metadata":{"name":name},"spec":spec})
}
fn service(mode: &str) -> Value {
    let mut env = config();
    for key in keys(mode) {
        env[key] = Value::Null;
    }
    let mut s = json!({"image":"@IMAGE@","platform":"linux/amd64","user":"1001:1001","init":true,"cap_drop":["ALL"],
      "security_opt":["no-new-privileges:true"],"environment":env,"command":command(mode),"restart":"no"});
    // L’image commune sonde le serveur HTTP. Les autres processus n’écoutent sur aucun port.
    if mode != "web" {
        s["healthcheck"] = json!({"disable": true});
    }
    match mode {
        "web" => {
            s["volumes"] = json!(["uploads:/app/uploads"]);
            s["expose"] = json!(["3000"]);
            s["restart"] = json!("unless-stopped");
            s["healthcheck"] = json!({"test":["CMD","curl","-fsS","http://127.0.0.1:3000/api/health"],"interval":"15s","timeout":"5s","retries":5,"start_period":"45s"});
        }
        "planificateur" => {
            s["profiles"] = json!(["horloge"]);
            s["environment"][scheduler::RECHARGE_ENABLED] = json!("${TEMPO_SCHEDULER_RECHARGE_ENABLED:-0}");
            s["restart"] = json!("unless-stopped");
        }
        _ => s["profiles"] = json!(["ponctuel"]),
    }
    s
}
fn postgres(pg: &str) -> Value {
    json!({
        "services":{"postgres":{"image":pg,"platform":"linux/amd64","restart":"unless-stopped",
        "environment":{"POSTGRES_PASSWORD_FILE":"/run/secrets/pg_admin"},"secrets":["pg_admin"],
        "volumes":["pgdata:/var/lib/postgresql/data"],"shm_size":"128mb",
        "healthcheck":{"test":["CMD","pg_isready","-U","postgres","-h","127.0.0.1"],"interval":"5s","timeout":"5s","retries":20}}},
        "secrets":{"pg_admin":{"environment":"POSTGRES_PASSWORD"}},"volumes":{"pgdata":{}}
    })
}
fn cron(c: &JobCadence) -> Result<String> {
    if let Some(minutes) = c.minutes {
        return Ok(format!("*/{minutes} * * * *"));
    }
    if let Some(m) = c.minute_of_day
        && c.iso_weekday.is_none()
        && c.month.is_none()
        && c.additional_minutes.is_empty()
    {
        return Ok(format!("{} {} {} * *", m % 60, m / 60, c.day.map_or_else(|| "*".into(), |d| d.to_string())));
    }
    Err("Horaire incompatible avec le calendrier de livraison.")
}
fn yaml(documents: &[Value]) -> Result<String> {
    let mut out = String::new();
    for doc in documents {
        out.push_str("---\n");
        out.push_str(&serde_json::to_string_pretty(doc).map_err(|_| "Document invalide.")?);
        out.push('\n');
    }
    Ok(out)
}
pub(super) fn model(prod: bool, pg: &str) -> Result<Files> {
    let mut files = Files::new();
    for (name, data) in [
        ("base.sql", include_str!("../../deploy/services/base.sql")),
        ("recette.sql", include_str!("../../deploy/services/recette.sql")),
        ("nginx.conf", include_str!("../../deploy/services/nginx.conf")),
    ] {
        files.insert(name.into(), data.into());
    }
    let mut comp = json!({"name":"tempo-@ENV@","volumes":{"uploads":{}},"services":{WEB:service("web"),"migration":service("migration"),"initialisation":service("initialisation")}});
    files.insert("postgres.yaml".into(), yaml(&[postgres(pg)])?);
    files.insert(
        "kubernetes/00-config.yaml".into(),
        yaml(&[json!({"apiVersion":"v1","kind":"ConfigMap","metadata":{"name":"tempo-config"},"data":config()})])?,
    );
    for (n, name, seconds) in [(1, "migration", 1800), (2, "initialisation", 300)] {
        files.insert(
            format!("kubernetes/0{n}-{name}.yaml"),
            yaml(&[resource("batch/v1", "Job", &format!("tempo-{name}"), job(name, seconds))])?,
        );
    }
    let pvc = resource(
        "v1",
        "PersistentVolumeClaim",
        "tempo-uploads",
        json!({"accessModes":["ReadWriteOnce"],"resources":{"requests":{"storage":"10Gi"}}}),
    );
    let web = resource(
        "apps/v1",
        "Deployment",
        WEB,
        json!({"replicas":1,"strategy":{"type":"Recreate"},"selector":{"matchLabels":{"app":WEB}},"template":pod("web")}),
    );
    let cluster = resource(
        "v1",
        "Service",
        WEB,
        json!({"type":"ClusterIP","selector":{"app":WEB},"ports":[{"name":"http","port":3000,"targetPort":"http"}]}),
    );
    files.insert("kubernetes/03-web.yaml".into(), yaml(&[pvc, web, cluster])?);
    if prod {
        let mut crons = vec![];
        let mut tsv = String::from("Tâche\tCron Europe/Paris\tLimite (s)\tCommande dans /app avec contrôle\n");
        comp["services"]["planificateur"] = service("planificateur");
        let suspended = crate::jobs::default_off_jobs();
        for (job_name, task) in scheduler::tasks()? {
            let name = job_name_str(job_name);
            let seconds = task.timeout.as_secs();
            let expr = cron(&task.cadence)?;
            let mut item = resource(
                "batch/v1",
                "CronJob",
                &format!("tempo-{name}"),
                json!({
                    "suspend":suspended.contains(&job_name),
                    "schedule":expr,"timeZone":"Europe/Paris","concurrencyPolicy":"Forbid","startingDeadlineSeconds":if expr.starts_with("*/"){180}else{3600},
                    "successfulJobsHistoryLimit":2,"failedJobsHistoryLimit":3,"jobTemplate":{"spec":job(name,seconds)}
                }),
            );
            item["metadata"]["labels"] = json!({"app":"tempo-taches"});
            crons.push(item);
            comp["services"][name] = service(name);
            tsv.push_str(&format!("{name}\t{expr}\t{seconds}\t/app/tempo services task {name}\n"));
        }
        files.insert("kubernetes/04-taches.yaml".into(), yaml(&crons)?);
        files.insert("taches.tsv".into(), tsv);
    }
    files.insert("compose.yaml".into(), yaml(&[comp])?);
    Ok(files)
}
