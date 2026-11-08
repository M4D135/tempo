import { afterEach, describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { gzipSync } from "node:zlib";

const helper = resolve("deploy/linux/lib/backup-manifest.mjs");
const temporary: string[] = [];
const volumes = ["uploads_prod", "uploads_dev", "uploads_staging", "caddy_data", "caddy_config"];
function temporaryDirectory() { const dir = mkdtempSync(join(tmpdir(), "tempo-backup-unit-")); temporary.push(dir); return dir; }
function run(...args: string[]) { return spawnSync(process.execPath, [helper, ...args], { encoding: "utf8" }); }
function tarEntry(name: string, body: string, type = "0") {
  const header = Buffer.alloc(512);
  header.write(name, 0, 100);
  header.write("0000600\0", 100, 8); header.write("0001751\0", 108, 8); header.write("0001751\0", 116, 8);
  header.write(Buffer.byteLength(body).toString(8).padStart(11, "0") + "\0", 124, 12);
  header.write("00000000000\0", 136, 12); header.fill(32, 148, 156); header.write(type, 156, 1);
  header.write("ustar\0", 257, 6); header.write("00", 263, 2);
  const checksum = header.reduce((a, b) => a + b, 0).toString(8).padStart(6, "0");
  header.write(checksum + "\0 ", 148, 8);
  const padded = Buffer.alloc(Math.ceil(Buffer.byteLength(body) / 512) * 512); padded.write(body);
  return Buffer.concat([header, padded]);
}
function archive(file: string, entries: Buffer[]) { writeFileSync(file, gzipSync(Buffer.concat([...entries, Buffer.alloc(1024)]))); }
function fixture() {
  const root = temporaryDirectory(); const bundle = join(root, "bundle"); mkdirSync(bundle);
  const instance = { instanceId: "a123456789012345", profile: "disposable-test", project: "tempo-test", containerPrefix: "tempo-test", network: "tempo-test", volumePrefix: "tempo_test", lanHost: "tempo.test", lanBind: "127.0.0.1", httpsPort: 443, httpPort: 80, organization: "test-org", adminEmail: "admin@example.test", devAdminLogin: "dev-admin", release: { sourceSha: "a".repeat(40), version: "before", image: "tempo:before" }, status: "pret" };
  const state = join(root, "instance.json"); writeFileSync(state, JSON.stringify(instance), { mode: 0o600 });
  const items = ["config/instance.json", "config/compose.env", ...["env.secrets", "env.postgres", "env.prod", "env.dev", "env.staging", "env.proxy"].map((s) => `config/secrets/${s}`), "config/caddy/Caddyfile", ...["prod", "dev", "staging"].flatMap((e) => [`databases/${e}.dump`, `databases/${e}.fingerprints.tsv`, `databases/${e}.migrations.tsv`])];
  for (const name of items) { const file = join(bundle, name); mkdirSync(resolve(file, ".."), { recursive: true }); writeFileSync(file, name === "config/instance.json" ? JSON.stringify(instance) : `synthetic fixture ${name}\n`, { mode: 0o600 }); }
  mkdirSync(join(bundle, "volumes"));
  for (const volume of volumes) archive(join(bundle, "volumes", `${volume}.tar.gz`), [tarEntry("./artifact.txt", volume)]);
  const metadata = join(root, "metadata.json"); writeFileSync(metadata, JSON.stringify({ imageIds: { app: "sha256:" + "1".repeat(64), postgres: "sha256:" + "2".repeat(64), proxy: "sha256:" + "3".repeat(64) }, runningServices: ["tempo-prod", "tempo-dev", "proxy"] }));
  return { root, bundle, state, instance, metadata };
}
afterEach(() => { for (const directory of temporary.splice(0)) rmSync(directory, { recursive: true, force: true }); });

describe("Linux backup bundle integrity", () => {
  it("accepts a complete snapshot after the same instance has upgraded", () => {
    const f = fixture(); expect(run("seal", f.bundle, f.metadata).status).toBe(0);
    writeFileSync(f.state, JSON.stringify({ ...f.instance, status: "mise-a-jour", release: { sourceSha: "b".repeat(40), version: "after", image: "tempo:after" } }));
    expect(run("verify", f.bundle, f.state).status).toBe(0);
  });
  it("rejects changed database content even with unchanged byte count", () => {
    const f = fixture(); expect(run("seal", f.bundle, f.metadata).status).toBe(0);
    const file = join(f.bundle, "databases/prod.dump"); const bytes = readFileSync(file); bytes[0] ^= 1; writeFileSync(file, bytes);
    expect(run("verify", f.bundle, f.state).status).toBe(1);
  });
  it("refuses a bundle missing the proxy CA volume", () => {
    const f = fixture(); rmSync(join(f.bundle, "volumes/caddy_data.tar.gz"));
    expect(run("seal", f.bundle, f.metadata).status).toBe(1);
  });
  it("rejects another tenant or identity even when the release matches", () => {
    const f = fixture(); expect(run("seal", f.bundle, f.metadata).status).toBe(0);
    writeFileSync(f.state, JSON.stringify({ ...f.instance, organization: "neighbor-org" }));
    expect(run("verify", f.bundle, f.state).status).toBe(1);
  });
  it("rejects unlisted files and symbolic links", () => {
    const f = fixture(); expect(run("seal", f.bundle, f.metadata).status).toBe(0);
    writeFileSync(join(f.bundle, "unexpected"), "not listed"); expect(run("verify", f.bundle, f.state).status).toBe(1);
    rmSync(join(f.bundle, "unexpected")); symlinkSync(f.state, join(f.bundle, "unexpected"));
    expect(run("verify", f.bundle, f.state).status).toBe(1);
  });
  it("does not print malformed JSON that could contain private material", () => {
    const f = fixture(); writeFileSync(f.metadata, '{"secret":"synthetic-private-marker');
    const result = run("seal", f.bundle, f.metadata);
    expect(result.status).toBe(1); expect(result.stderr + result.stdout).not.toContain("synthetic-private-marker");
  });
});

describe("Linux volume archive validation", () => {
  it("accepts regular content and directories, including UTF-8 names", () => {
    const file = join(temporaryDirectory(), "volume.tar.gz"); archive(file, [tarEntry("./", "", "5"), tarEntry("./été.txt", "hello")]);
    expect(run("validate-tar", file).status).toBe(0);
  });
  it.each(["../escape", "/absolute", "./nested/../../escape"])("rejects escaping archive name %s", (name) => {
    const file = join(temporaryDirectory(), "volume.tar.gz"); archive(file, [tarEntry(name, "unsafe")]);
    expect(run("validate-tar", file).status).toBe(1);
  });
  it.each(["1", "2", "3", "4", "6"])("rejects links and special file type %s", (type) => {
    const file = join(temporaryDirectory(), "volume.tar.gz"); archive(file, [tarEntry("./file", "", type)]);
    expect(run("validate-tar", file).status).toBe(1);
  });
  it("rejects a truncated compressed archive", () => {
    const file = join(temporaryDirectory(), "volume.tar.gz"); archive(file, [tarEntry("./file", "content")]); const bytes = readFileSync(file); writeFileSync(file, bytes.subarray(0, bytes.length - 8));
    expect(run("validate-tar", file).status).toBe(1);
  });
  it("accepts a real platform tar archive with long names", () => {
    const dir = temporaryDirectory(); const contents = join(dir, "contents"); mkdirSync(contents); writeFileSync(join(contents, "long-" + "é".repeat(80)), "file content");
    const file = join(dir, "volume.tar.gz"); execFileSync("tar", ["--format=posix", "-czf", file, "-C", contents, "."]);
    expect(run("validate-tar", file).status).toBe(0);
  });
});

it("preserves which services were running when backup stops and resumes them", () => {
  const dir = temporaryDirectory(); const log = join(dir, "calls");
  const script = `source "$1"; source "$2"; TEMPO_PROJECT_NAME=owned; compose(){ if [[ "$1" == ps ]]; then case "$3" in tempo-prod) printf aaaaaaaaaaaa ;; tempo-dev) printf bbbbbbbbbbbb ;; tempo-staging) printf cccccccccccc ;; proxy) printf dddddddddddd ;; esac; else printf '%s\\n' "$*" >>"$CALLS"; fi; }; docker(){ if [[ "$3" == *Labels* ]]; then printf owned; elif [[ "$4" == cccccccccccc ]]; then printf false; else printf true; fi; }; backup_pause; backup_resume`;
  const result = spawnSync("bash", ["-c", script, "test", resolve("deploy/linux/lib/common.sh"), resolve("deploy/linux/lib/backup.sh")], { encoding: "utf8", env: { ...process.env, CALLS: log } });
  expect(result.status, result.stderr).toBe(0);
  expect(readFileSync(log, "utf8").split("\n").filter(Boolean)).toEqual(["stop tempo-prod tempo-dev proxy", "start tempo-prod tempo-dev proxy"]);
});

// Reference: the previous algorithm fed each complete COPY output directly to
// SHA256 and obtained its row count separately. These fixtures preserve those
// exact COPY bytes, including escaped JSON and trailing line feeds.
describe("batched database fingerprint stream", () => {
  const fingerprintHelper = resolve("deploy/linux/lib/backup-fingerprint.mjs");
  const marker = "@tempo-backup-v1:";
  const migration = `20261024_example|${"a".repeat(64)}|t|f|1\n`;
  function framed(tables: Record<string, string[]>) {
    return Object.entries(tables).map(([name, rows]) => `${marker}table:${name}\n${rows.join("")}${marker}end:${name}\n`).join("") + `${marker}migrations\n${migration}${marker}complete\n`;
  }
  function consume(input: string | Buffer) {
    const prefix = join(temporaryDirectory(), "database");
    const result = spawnSync(process.execPath, [fingerprintHelper, prefix], { input, encoding: "utf8" });
    return { result, prefix };
  }
  it("matches reference SHA256 and counts for escaped rows, Unicode, marker strings and empty tables", async () => {
    const { createHash } = await import("node:crypto");
    const rows = [
      '{"id":"1","text":"line\\\\nnext\\\\tcolumn","literal":"@tempo-backup-v1:complete"}\n',
      '{"id":"2","text":"é漢字","literal":"\\\\\\\\"}\n',
    ];
    const { result, prefix } = consume(framed({ Artifact: rows, Empty: [] }));
    expect(result.status, result.stderr).toBe(0);
    const oldHash = createHash("sha256").update(rows.join("")).digest("hex");
    const emptyHash = createHash("sha256").update("").digest("hex");
    expect(readFileSync(prefix + ".fingerprints.tsv", "utf8")).toBe(`Artifact\t2\t${oldHash}\nEmpty\t0\t${emptyHash}\n`);
    expect(readFileSync(prefix + ".migrations.tsv", "utf8")).toBe(migration);
  });
  it("hashes a large COPY row incrementally without changing its bytes", async () => {
    const { createHash } = await import("node:crypto");
    const row = JSON.stringify({ text: "é".repeat(200_000) }) + "\n";
    const { result, prefix } = consume(framed({ Artifact: [row] }));
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(prefix + ".fingerprints.tsv", "utf8")).toBe(`Artifact\t1\t${createHash("sha256").update(row).digest("hex")}\n`);
  });
  it.each([
    ["duplicate table", `${marker}table:A\n${marker}end:A\n${marker}table:A\n${marker}end:A\n`],
    ["out-of-order table", `${marker}table:Z\n${marker}end:Z\n${marker}table:A\n${marker}end:A\n`],
    ["mismatched end", `${marker}table:A\n${marker}end:B\n`],
    ["unsafe name", `${marker}table:../A\n${marker}end:../A\n`],
    ["unexpected row", `${marker}table:A\nnot-a-copy-json-row\n${marker}end:A\n`],
  ])("refuses %s and emits no proof", (_label, body) => {
    const { result, prefix } = consume(body + `${marker}migrations\n${migration}${marker}complete\n`);
    expect(result.status).toBe(1);
    expect(() => readFileSync(prefix + ".fingerprints.tsv")).toThrow();
  });
  it.each([
    ["row", `${marker}table:A\n{"unfinished":`],
    ["table", `${marker}table:A\n{}\n`],
    ["missing completion", `${marker}table:A\n${marker}end:A\n${marker}migrations\n${migration}`],
    ["missing migrations", `${marker}table:A\n${marker}end:A\n${marker}migrations\n${marker}complete\n`],
    ["data after completion", framed({ A: [] }) + "private-tail\n"],
  ])("refuses truncation or invalid termination: %s", (_label, input) => {
    const { result, prefix } = consume(input);
    expect(result.status).toBe(1);
    expect(() => readFileSync(prefix + ".fingerprints.tsv")).toThrow();
    expect(result.stderr + result.stdout).not.toContain("private-tail");
  });
  it("runs one psql stream per database with a read-only repeatable snapshot", () => {
    const dir = temporaryDirectory(); const calls = join(dir, "calls"); const sqlFile = join(dir, "sql"); const prefix = join(dir, "database");
    const input = framed({ A: [] }); const streamFile = join(dir, "stream"); writeFileSync(streamFile, input);
    const script = 'source "$1"; source "$2"; backup_sql(){ printf call >>"$CALLS"; cat >"$SQL"; cat "$STREAM"; }; backup_fingerprint tempo_operator tempo_prod_test "$3"';
    const result = spawnSync("bash", ["-c", script, "test", resolve("deploy/linux/lib/common.sh"), resolve("deploy/linux/lib/backup.sh"), prefix], { encoding: "utf8", env: { ...process.env, CALLS: calls, SQL: sqlFile, STREAM: streamFile } });
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(calls, "utf8")).toBe("call");
    const sql = readFileSync(sqlFile, "utf8");
    expect(sql).toContain("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;");
    expect(sql).toContain("\\gexec");
    expect(sql).toContain("COMMIT;\n\\echo @tempo-backup-v1:complete");
  });
});
