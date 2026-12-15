"""Fabriquer le pack de services depuis un installateur hors ligne vérifié.
Python 3.10+ et PyYAML sur le poste de fabrication uniquement.
"""

import argparse
import gzip
import hashlib
import json
import re
import shutil
import tarfile
import textwrap
from pathlib import Path

import yaml

ICI = Path(__file__).resolve().parent
MODELE = {
    "TEMPO_ENV": "@ENV@",
    "NODE_ENV": "production",
    "HOME": "/home/tempo",
    "PORT": "3000",
    "HOSTNAME": "0.0.0.0",
    "APP_BASE_URL": "https://@HOTE@",
    "UPLOADS_DIR": "/app/uploads",
    "SESSION_COOKIE_NAME": "tempo_@ENV@_session",
    "SESSION_TTL_HOURS": "168",
    "LOG_LEVEL": "info",
    "NEXT_TELEMETRY_DISABLED": "1",
    "CHECKPOINT_DISABLE": "1",
    "TEMPO_IDENTITY_AUTHORITY": "local",
    "TEMPO_IDENTITY_AUTHORITY_HOST": "0",
    "TEMPO_RESET_ENABLED": "0",
    "API_RATE_LIMIT_MAX": "300",
    "API_RATE_LIMIT_WINDOW_MS": "60000",
}
DB = "DATABASE_URL"
OP = "TEMPO_OPERATOR_URL"
HASH = "TEMPO_FIRST_RUN_CODE_HASH"
APP = [DB, "SSO_SECRET_KEY", "NEXT_SERVER_ACTIONS_ENCRYPTION_KEY", "MAIL_ACTION_SECRET"]
MAIL = ["SMTP_HOST", "SMTP_PORT", "SMTP_SECURE", "SMTP_USER", "SMTP_PASS", "MAIL_FROM"]
SECRET = {OP: "tempo-migration", HASH: "tempo-initialisation", **dict.fromkeys(APP, "tempo-app")}
WEB = "tempo-web"
CMD = "node /opt/tempo/controle.mjs "
RUN = {
    "migration": CMD + "migration",
    "initialisation": CMD
    + "initialisation && exec node --import tsx deploy/linux/bootstrap/arm-first-run.ts --organization tempo",
    "web": CMD + "web && exec node server.js",
    "planificateur": CMD + "taches && exec node --import tsx /opt/tempo/planifier.mjs",
}


def commande(mode):
    return ["sh", "-ec", RUN[mode]]


def secret_keys(mode):
    if mode == "migration":
        return [OP]
    if mode == "initialisation":
        return [DB, HASH]
    return APP


class Yaml(yaml.SafeDumper):
    def ignore_aliases(self, data):
        return True


def chaine(d, texte):
    return d.represent_scalar("tag:yaml.org,2002:str", texte, style="|" if "\n" in texte else None)


Yaml.add_representer(str, chaine)


def ecrire(path, *documents):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        yaml.dump_all(documents, Dumper=Yaml, sort_keys=False, allow_unicode=True, width=120)
    )


def objet(version, kind, nom, **attributs):
    return dict(apiVersion=version, kind=kind, metadata={"name": nom}, **attributs)


def pod(mode):
    web = mode == "web"
    cont = {
        "name": "tempo",
        "image": "@IMAGE@",
        "imagePullPolicy": "IfNotPresent",
        "command": commande(mode),
        "securityContext": {"allowPrivilegeEscalation": False, "capabilities": {"drop": ["ALL"]}},
        "envFrom": [{"configMapRef": {"name": "tempo-config"}}],
        "env": [
            {"name": k, "valueFrom": {"secretKeyRef": {"name": SECRET[k], "key": k}}}
            for k in secret_keys(mode)
        ],
        "resources": {"requests": {"cpu": "100m", "memory": "256Mi"}, "limits": {"memory": "1Gi"}},
        "volumeMounts": [{"name": "outils", "mountPath": "/opt/tempo", "readOnly": True}],
    }
    if mode not in ("migration", "initialisation"):
        cont["env"] += [
            {
                "name": k,
                "valueFrom": {"secretKeyRef": {"name": "tempo-smtp", "key": k, "optional": True}},
            }
            for k in MAIL
        ]
    spec = {
        "automountServiceAccountToken": False,
        "enableServiceLinks": False,
        "nodeSelector": {"kubernetes.io/os": "linux", "kubernetes.io/arch": "amd64"},
        "securityContext": {
            "runAsNonRoot": True,
            "runAsUser": 1001,
            "runAsGroup": 1001,
            "fsGroup": 1001,
            "seccompProfile": {"type": "RuntimeDefault"},
        },
        "restartPolicy": "Always" if web else "Never",
        "containers": [cont],
        "volumes": [{"name": "outils", "configMap": {"name": "tempo-outils"}}],
    }
    if web:
        cont.update(
            ports=[{"name": "http", "containerPort": 3000}],
            startupProbe={
                "tcpSocket": {"port": "http"},
                "periodSeconds": 5,
                "failureThreshold": 36,
            },
            readinessProbe={
                "httpGet": {"path": "/api/health", "port": "http"},
                "periodSeconds": 10,
                "timeoutSeconds": 5,
            },
            livenessProbe={
                "tcpSocket": {"port": "http"},
                "periodSeconds": 20,
                "failureThreshold": 3,
            },
        )
        cont["volumeMounts"].append({"name": "uploads", "mountPath": "/app/uploads"})
        spec["volumes"].append(
            {"name": "uploads", "persistentVolumeClaim": {"claimName": "tempo-uploads"}}
        )
    return {"metadata": {"labels": {"app": WEB if web else "tempo-" + mode}}, "spec": spec}


def job(mode, secondes):
    return {"backoffLimit": 0, "activeDeadlineSeconds": secondes, "template": pod(mode)}


def kube(communs, production, taches):
    dossier = communs / "kubernetes"
    ecrire(
        dossier / "00-config.yaml",
        objet("v1", "ConfigMap", "tempo-config", data=MODELE),
        objet(
            "v1",
            "ConfigMap",
            "tempo-outils",
            data={"controle.mjs": (ICI / "controle.mjs").read_text()},
        ),
    )
    for ordre, mode in enumerate(("migration", "initialisation"), 1):
        ecrire(
            dossier / f"0{ordre}-{mode}.yaml",
            objet("batch/v1", "Job", "tempo-" + mode, spec=job(mode, 1800 if ordre == 1 else 300)),
        )
    ecrire(
        dossier / "03-web.yaml",
        objet(
            "v1",
            "PersistentVolumeClaim",
            "tempo-uploads",
            spec={"accessModes": ["ReadWriteOnce"], "resources": {"requests": {"storage": "10Gi"}}},
        ),
        objet(
            "apps/v1",
            "Deployment",
            WEB,
            spec={
                "replicas": 1,
                "strategy": {"type": "Recreate"},
                "selector": {"matchLabels": {"app": WEB}},
                "template": pod("web"),
            },
        ),
        objet(
            "v1",
            "Service",
            WEB,
            spec={
                "type": "ClusterIP",
                "selector": {"app": WEB},
                "ports": [{"name": "http", "port": 3000, "targetPort": "http"}],
            },
        ),
    )
    crons = []
    for nom, (horaire, maximum) in taches.items():
        t = objet(
            "batch/v1",
            "CronJob",
            "tempo-" + nom,
            spec={
                "schedule": horaire,
                "timeZone": "Europe/Paris",
                "concurrencyPolicy": "Forbid",
                "startingDeadlineSeconds": 180 if horaire.startswith("*/") else 3600,
                "successfulJobsHistoryLimit": 2,
                "failedJobsHistoryLimit": 3,
                "jobTemplate": {"spec": job(nom, maximum)},
            },
        )
        t["metadata"]["labels"] = {"app": "tempo-taches"}
        crons.append(t)
    ecrire(production / "kubernetes/04-taches.yaml", *crons)


def service(mode):
    env = {**MODELE, **dict.fromkeys(secret_keys(mode))}
    if mode not in ("migration", "initialisation"):
        env.update(dict.fromkeys(MAIL))
    spec = {
        "image": "@IMAGE@",
        "platform": "linux/amd64",
        "user": "1001:1001",
        "init": True,
        "cap_drop": ["ALL"],
        "security_opt": ["no-new-privileges:true"],
        "environment": env,
        "volumes": ["./outils:/opt/tempo:ro"],
        "command": commande(mode),
        "restart": "no",
    }
    if mode == "web":
        spec["volumes"].append("uploads:/app/uploads")
        spec.update(
            expose=["3000"],
            restart="unless-stopped",
            healthcheck={
                "test": ["CMD", "curl", "-fsS", "http://127.0.0.1:3000/api/health"],
                "interval": "15s",
                "timeout": "5s",
                "retries": 5,
                "start_period": "45s",
            },
        )
    elif mode == "planificateur":
        spec.update(profiles=["horloge"], restart="unless-stopped")
    else:
        spec.update(profiles=["ponctuel"])
    return spec


def compose(communs, production, pg, taches):
    ecrire(
        communs / "compose.yaml",
        {
            "name": "tempo-@ENV@",
            "volumes": {"uploads": {}},
            "services": {
                "migration": service("migration"),
                "initialisation": service("initialisation"),
                WEB: service("web"),
            },
        },
    )
    suite = {nom: service(nom) for nom in ["planificateur", *taches]}
    (production / "suite-compose.txt").write_text(
        textwrap.indent(yaml.dump(suite, Dumper=Yaml, sort_keys=False, width=120), "  ")
    )
    ecrire(
        communs / "postgres.yaml",
        {
            "services": {
                "postgres": {
                    "image": pg,
                    "platform": "linux/amd64",
                    "restart": "unless-stopped",
                    "environment": {"POSTGRES_PASSWORD_FILE": "/run/secrets/pg_admin"},
                    "secrets": ["pg_admin"],
                    "volumes": ["pgdata:/var/lib/postgresql/data"],
                    "shm_size": "128mb",
                    "healthcheck": {
                        "test": ["CMD", "pg_isready", "-U", "postgres", "-h", "127.0.0.1"],
                        "interval": "5s",
                        "timeout": "5s",
                        "retries": 20,
                    },
                }
            },
            "secrets": {"pg_admin": {"environment": "POSTGRES_PASSWORD"}},
            "volumes": {"pgdata": {}},
        },
    )


def lire_taches(lire):
    texte = lire("deploy/linux/bin/tempo-taches.sh")

    def tableau(nom):
        return re.search("^" + nom + r"=\(([^)]+)\)", texte, re.MULTILINE)[1].split()

    noms, scripts = tableau("jobs"), tableau("scripts")
    if len(scripts) != 10 or noms[10:] != ["backup", "restore-test"]:
        raise ValueError("Liste de tâches modifiée")
    taches = {}
    for nom, script in zip(noms, scripts):
        if not re.fullmatch("[a-z-]+", nom + script):
            raise ValueError("Nom non pris en charge")
        calendrier = lire("deploy/vps/tempo-" + nom + ".timer")
        service = lire("deploy/vps/tempo-" + nom + ".service")
        maximum = int(re.search(r"^TimeoutStartSec=(\d+)min$", service, re.MULTILINE)[1]) * 60
        ligne = re.search(r"^OnCalendar=(.+)$", calendrier, re.MULTILINE)[1]
        if ligne == "*:0/5":
            cron = "*/5 * * * *"
        else:
            jour, h, m = re.fullmatch(
                r"\*-\*-(\*|01) (\d\d):(\d\d):00 Europe/Paris", ligne
            ).groups()
            cron = f"{int(m)} {int(h)} {'1' if jour == '01' else '*'} * *"
        taches[nom] = (cron, maximum)
        RUN[nom] = CMD + "taches && exec node --import tsx scripts/" + script + ".ts"
    return taches


def sha(f):
    h = hashlib.sha256()
    for b in iter(lambda: f.read(2**20), b""):
        h.update(b)
    return h.hexdigest()


def extraire(inst, empreinte, dest):
    with inst.open("rb") as f:
        if sha(f) != empreinte:
            raise ValueError("Empreinte de l’installateur incorrecte")
        f.seek(0)
        entete = f.read(512 * 1024).split(b"__TEMPO_PAYLOAD_BELOW__\n", 1)[0]
        f.seek(len(entete) + len(b"__TEMPO_PAYLOAD_BELOW__\n"))
        if (
            sha(f)
            != re.search(rb"^PAYLOAD_SHA256='([a-f0-9]{64})'", entete, re.MULTILINE)[1].decode()
        ):
            raise ValueError("Charge utile incorrecte")
        f.seek(len(entete) + len(b"__TEMPO_PAYLOAD_BELOW__\n"))
        with tarfile.open(fileobj=f, mode="r:") as tar:

            def lire(path):
                return tar.extractfile("tempo/" + path).read().decode()

            info = json.load(tar.extractfile("offline/OFFLINE.json"))
            if (
                info["architecture"] != "amd64"
                or json.loads(lire("MANIFEST.json"))["sourceSha"] != info["sourceSha"]
            ):
                raise ValueError("Release incompatible")
            sommes = {
                n.removeprefix("./"): s
                for s, n in (
                    l.split("  ", 1)
                    for l in tar.extractfile("offline/SHA256SUMS").read().decode().splitlines()
                )
            }
            d = dest / "images"
            d.mkdir(parents=True)
            data = {"source": info["sourceSha"], "architecture": "linux/amd64", "images": {}}
            for nom in ("app", "postgres"):
                path = "images/" + nom + ".tar.gz"
                ref = info["images"][nom]["ref"]
                with (
                    tar.extractfile("offline/" + path) as source,
                    (dest / path).open("xb") as sortie,
                ):
                    shutil.copyfileobj(source, sortie, 2**20)
                with (dest / path).open("rb") as b:
                    if sha(b) != sommes[path]:
                        raise ValueError("Empreinte image invalide")
                with tarfile.open(dest / path) as image:
                    (m,) = json.load(image.extractfile("manifest.json"))
                    config = image.extractfile(m["Config"]).read()
                    config_digest = "sha256:" + hashlib.sha256(config).hexdigest()
                    if m["Config"] != config_digest.replace("sha256:", "blobs/sha256/"):
                        raise ValueError("Empreinte de configuration incorrecte")
                    c = json.loads(config)
                    index = json.load(image.extractfile("index.json"))
                    # Le même index peut inclure des attestations ou d’autres plateformes.
                    correspondances = set()
                    for entree in index["manifests"]:
                        digest = entree["digest"]
                        if not re.fullmatch("sha256:[0-9a-f]{64}", digest):
                            raise ValueError("Référence de manifeste invalide")
                        chemin = digest.replace("sha256:", "blobs/sha256/")
                        brut = image.extractfile(chemin).read()
                        if "sha256:" + hashlib.sha256(brut).hexdigest() != digest:
                            raise ValueError("Empreinte de manifeste incorrecte")
                        manifeste = json.loads(brut)
                        if manifeste.get("config", {}).get("digest") == config_digest:
                            couches = [
                                couche["digest"].replace("sha256:", "blobs/sha256/")
                                for couche in manifeste["layers"]
                            ]
                            if couches == m["Layers"]:
                                correspondances.add(digest)
                    if len(correspondances) != 1:
                        raise ValueError("Manifeste OCI absent ou ambigu pour " + ref)
                    if ref not in m["RepoTags"] or (c["os"], c["architecture"]) != (
                        "linux",
                        "amd64",
                    ):
                        raise ValueError("Image incorrecte")
                    if nom == "app" and (
                        c["config"]["User"] != "tempo"
                        or c["config"]["Cmd"] != ["node", "server.js"]
                    ):
                        raise ValueError("Image applicative incompatible")
                    data["images"][nom] = {
                        "ref": ref,
                        "archive": path,
                        "sha256": sommes[path],
                        "config_digest": config_digest,
                        "manifest_digest": correspondances.pop(),
                    }
            (dest / "images.json").write_text(json.dumps(data, indent=2) + "\n")
            return lire_taches(lire), data["images"]["postgres"]["ref"]


def assembler(dest, taches, pg):
    commun = dest / "modeles/commun"
    production = dest / "modeles/production"
    for d in (commun, production):
        (d / "outils").mkdir(parents=True, exist_ok=True)
    ref = json.loads((dest / "images.json").read_text())["images"]["app"]["ref"]
    guide = (
        (ICI / "LISEZ-MOI.md")
        .read_text()
        .replace("tempo-bundle/app:be430f5628a2", ref)
        .replace("be430f5628a2", ref.rsplit(":", 1)[1])
    )
    (dest / "LISEZ-MOI.md").write_text(guide)
    for nom in ["configurer.py", "code.py", "verifier.py", "RECETTE.md"]:
        shutil.copyfile(ICI / nom, dest / nom)
    for nom in ["base.sql", "recette.sql", "nginx.conf"]:
        shutil.copyfile(ICI / nom, commun / nom)
    shutil.copyfile(ICI / "controle.mjs", commun / "outils/controle.mjs")
    shutil.copyfile(ICI / "planifier.mjs", production / "outils/planifier.mjs")
    kube(commun, production, taches)
    compose(commun, production, pg, taches)
    with (production / "taches.tsv").open("w") as f:
        f.write("Tâche\tCron Europe/Paris\tLimite (s)\tCommande dans /app après contrôle\n")
        for nom, (cron, maximum) in taches.items():
            f.write(f"{nom}\t{cron}\t{maximum}\t{RUN[nom].split('exec ')[-1]}\n")


def livrer(dest, guide):
    if guide:
        shutil.copyfile(guide, dest / "Tempo-guide-administration.pdf")
    with (dest / "SHA256SUMS").open("x") as out:
        for chemin in sorted(dest.rglob("*")):
            if chemin.is_file() and chemin.name != "SHA256SUMS":
                with chemin.open("rb") as f:
                    print(sha(f), chemin.relative_to(dest), sep="  ", file=out)
    if not guide:
        return
    archive = dest.parent / "Tempo-services-amd64.tar.gz"

    def normaliser(m):
        m.uid = m.gid = m.mtime = 0
        m.uname = m.gname = ""
        m.mode = 0o755 if m.isdir() else 0o644
        return m

    with (
        archive.open("xb") as f,
        gzip.GzipFile(fileobj=f, mode="wb", mtime=0, compresslevel=1) as gz,
        tarfile.open(fileobj=gz, mode="w", format=tarfile.USTAR_FORMAT) as tar,
    ):
        tar.add(dest, arcname="Tempo-services", filter=normaliser)
    with archive.open("rb") as f, Path(str(archive) + ".sha256").open("x") as out:
        print(sha(f), archive.name, sep="  ", file=out)


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("installateur", type=Path)
    cli.add_argument("sha256")
    cli.add_argument("destination", type=Path)
    cli.add_argument("--guide", type=Path)
    args = cli.parse_args()
    args.destination.mkdir(parents=True)
    assembler(args.destination, *extraire(args.installateur, args.sha256, args.destination))
    livrer(args.destination, args.guide)
