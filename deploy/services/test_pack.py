"""Contrôles du pack livré, sans moteur de conteneurs. Utilise PyYAML."""

import hashlib
import json
import re
import subprocess
import sys
import tempfile
from pathlib import Path

import yaml

pack = Path(sys.argv[1]).resolve()
images = json.loads((pack / "images.json").read_text())
assert images["architecture"] == "linux/amd64"
assert set(images["images"]) == {"app", "postgres"}
for image in images["images"].values():
    for field in ("config_digest", "manifest_digest"):
        assert re.fullmatch("sha256:[0-9a-f]{64}", image[field])
    assert image["config_digest"] != image["manifest_digest"]

for line in (pack / "SHA256SUMS").read_text().splitlines():
    digest, rel = line.split("  ", 1)
    h = hashlib.sha256()
    with (pack / rel).open("rb") as f:
        for b in iter(lambda: f.read(2**20), b""):
            h.update(b)
    assert h.hexdigest() == digest, rel

with tempfile.TemporaryDirectory() as work:

    def rendre(url, env="prod", dossier="site", ok=True):
        cmd = [
            sys.executable,
            str(pack / "configurer.py"),
            "--env",
            env,
            "--url",
            url,
            "--dossier",
            dossier,
        ]
        code = subprocess.run(cmd, cwd=work, capture_output=True, check=False).returncode
        assert (code == 0) == ok, (dossier, env)

    for url in (
        "http://tempo.exemple.fr",
        "https://test.invalid",
        "https://tempo.exemple.fr/path",
        "https://tempo.exemple.fr:8888",
    ):
        rendre(url, ok=False)
    for env in ("prod", "staging", "dev"):
        url = "https://" + env + ".exemple.fr"
        rendre(url, env, env)
        rendre(url, env, env, ok=False)
        racine = Path(work) / env
        comp = yaml.safe_load((racine / "compose.yaml").read_text())["services"]
        assert len(comp) == (14 if env == "prod" else 3)
        for nom, service in comp.items():
            assert (
                "ports" not in service and "build" not in service and service["user"] == "1001:1001"
            )
            variables = service["environment"]
            assert variables["APP_BASE_URL"] == url and variables["TEMPO_ENV"] == env
            assert ("TEMPO_OPERATOR_URL" in variables) == (nom == "migration")
            assert ("TEMPO_FIRST_RUN_CODE_HASH" in variables) == (nom == "initialisation")
            assert ("DATABASE_URL" in variables) == (nom != "migration")
            assert service["image"] == images["images"]["app"]["ref"]
        crons = []
        for path in (racine / "kubernetes").glob("*.yaml"):
            for r in yaml.safe_load_all(path.read_text()):
                kind = r["kind"]
                assert kind != "Secret"
                if kind == "Service":
                    assert r["spec"]["type"] == "ClusterIP"
                if kind == "ConfigMap" and "controle.mjs" in r["data"]:
                    assert r["data"]["controle.mjs"] == (racine / "outils/controle.mjs").read_text()
                if kind not in ("Job", "CronJob", "Deployment"):
                    continue
                spec = r["spec"]
                nom = (
                    r["metadata"]["name"].removeprefix("tempo-")
                    if kind != "Deployment"
                    else "tempo-web"
                )
                if kind == "CronJob":
                    assert (
                        spec["timeZone"] == "Europe/Paris" and spec["concurrencyPolicy"] == "Forbid"
                    )
                    crons.append(nom)
                    spec = spec["jobTemplate"]["spec"]
                container = spec["template"]["spec"]["containers"][0]
                assert container["command"] == comp[nom]["command"]
                assert container["image"] == comp[nom]["image"]
                keys = {item["name"] for item in container["env"]}
                assert keys == {k for k, v in comp[nom]["environment"].items() if v is None}
        assert len(set(crons)) == (10 if env == "prod" else 0)
        print(env, len(comp), "services Compose,", len(crons), "CronJobs")
