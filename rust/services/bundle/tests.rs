use super::*;
use uuid::Uuid;
struct Dir(PathBuf);
impl Dir {
    fn new() -> Self {
        let d = std::env::temp_dir().join(format!("tempo-pack-{}", Uuid::new_v4().simple()));
        fs::create_dir(&d).unwrap();
        Self(d)
    }
}
impl Drop for Dir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
fn tar(entries: Vec<(&str, Vec<u8>)>) -> Vec<u8> {
    let mut t = tar::Builder::new(Vec::new());
    for (name, data) in entries {
        let mut h = tar::Header::new_ustar();
        h.set_size(data.len() as u64);
        h.set_cksum();
        t.append_data(&mut h, name, &data[..]).unwrap();
    }
    t.into_inner().unwrap()
}
fn bytes(v: Value) -> Vec<u8> {
    serde_json::to_vec(&v).unwrap()
}
pub(crate) fn image(tag: &str, corrupt: bool, arch: &str) -> Vec<u8> {
    let config =
        bytes(json!({"os":"linux","architecture":arch,"config":{"User":"tempo","Cmd":["/app/tempo","serve"]}}));
    let layer = vec![42; 18];
    let cfg = digest(&config[..]).unwrap();
    let content = digest(&layer[..]).unwrap();
    let manifest =
        bytes(json!({"config":{"digest":format!("sha256:{cfg}")},"layers":[{"digest":format!("sha256:{content}")}]}));
    let m = digest(&manifest[..]).unwrap();
    let file = |sha: &str| format!("blobs/sha256/{sha}");
    let archive = tar(vec![
        ("manifest.json", bytes(json!([{"Config":file(&cfg),"RepoTags":[tag],"Layers":[file(&content)]}]))),
        ("index.json", bytes(json!({"manifests":[{"digest":format!("sha256:{m}")}]}))),
        (&file(&cfg), config),
        (&file(&content), if corrupt { vec![43; 18] } else { layer }),
        (&file(&m), manifest),
    ]);
    let mut gz = GzEncoder::new(Vec::new(), Compression::fast());
    gz.write_all(&archive).unwrap();
    gz.finish().unwrap()
}
fn installer() -> Vec<u8> {
    let app = "tempo-bundle/app:20261226";
    let pg = "postgres:16";
    let a = image(app, false, "amd64");
    let b = image(pg, false, "amd64");
    let sha1 = "e".repeat(40);
    let list = format!(
        "{}  images/app.tar.gz\n{}  ./images/postgres.tar.gz\n",
        digest(&a[..]).unwrap(),
        digest(&b[..]).unwrap()
    );
    let payload = tar(vec![
        ("tempo/MANIFEST.json", bytes(json!({"sourceSha":sha1}))),
        (
            "offline/OFFLINE.json",
            bytes(json!({"sourceSha":sha1,"architecture":"amd64","images":{"app":{"ref":app},"postgres":{"ref":pg}}})),
        ),
        ("offline/SHA256SUMS", list.into_bytes()),
        ("offline/images/app.tar.gz", a),
        ("offline/images/postgres.tar.gz", b),
    ]);
    let mut out = format!("PAYLOAD_SHA256='{}'\n", digest(&payload[..]).unwrap()).into_bytes();
    out.extend(MARKER);
    out.extend(payload);
    out
}
#[test]
fn verified_input_and_reproducible_archive_are_both_checked() {
    let root = Dir::new();
    let p = &root.0;
    let input = p.join("offline.run");
    let tool = p.join("linux-amd64");
    let guide = p.join("example.pdf");
    write(&input, &installer()).unwrap();
    let mut header = [0; 20];
    header[..6].copy_from_slice(b"\x7fELF\x02\x01");
    header[18] = 62;
    write(&tool, &header).unwrap();
    write(&guide, b"%PDF-1.6").unwrap();
    let mut archives = vec![];
    for d in ["one", "two"] {
        let pack = p.join(d).join("pack");
        let s = |p: &Path| p.to_str().unwrap().to_string();
        let args = [
            s(&input),
            file_digest(&input).unwrap(),
            s(&pack),
            "--outil".into(),
            s(&tool),
            "--guide".into(),
            s(&guide),
        ];
        build(&args).unwrap();
        assert!(build(&args).is_err());
        let target = p.join(d).join(ARCHIVE);
        archives.push(file_digest(&target).unwrap());
        check(&pack).unwrap();
        fs::write(pack.join("modeles/commun/base.sql"), b"change").unwrap();
        assert!(check(&pack).is_err());
    }
    assert!(archives[0] == archives[1]);
    let mut changed = installer();
    changed.pop();
    fs::write(&input, &changed).unwrap();
    assert!(payload(&input, &file_digest(&input).unwrap()).is_err());
}
#[test]
fn reject_tampered_blob_wrong_platform_and_unsafe_inventory() {
    let dir = Dir::new();
    let path = dir.0.join("app.tar.gz");
    for (corrupt, arch) in [(true, "amd64"), (false, "arm64")] {
        fs::write(&path, image("tempo:1", corrupt, arch)).unwrap();
        assert!(oci::inspect(&path, "app", "tempo:1", &file_digest(&path).unwrap()).is_err());
    }
    let sha = "1".repeat(64);
    for name in ["/var/dir", "a/../b", "./../c", "d\\e"] {
        assert!(sums(&format!("{sha}  {name}")).is_err());
    }
    assert!(sums(&format!("{sha}  a\n{sha}  ./a\n")).is_err());
}
