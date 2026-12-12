import { chmod, link, mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { Document } from "./archive";

function finite(_key: string, value: unknown) {
  if (typeof value === "number" && !Number.isFinite(value)) throw new Error("Non-finite number");
  return value;
}

export async function stage(directory: string, name: string, rows: Iterable<Document>) {
  const path = join(directory, name);
  await mkdir(path, { recursive: true });
  const writer = Bun.file(join(path, "documents.jsonl")).writer();
  try {
    for (const row of rows) writer.write(JSON.stringify(row, finite) + "\n");
  } finally { await writer.end(); }
}

// Python's standard ZIP64 writer streams the original blobs without extracting archive paths.
// Preserve untouched component tables verbatim; generated schemas describe the *old* rows only.
const pack = String.raw`
import base64, hashlib, json, pathlib, re, shutil, sys, zipfile
root = pathlib.Path('rows')
with zipfile.ZipFile(sys.argv[1]) as source, zipfile.ZipFile('snapshot.zip', 'x', zipfile.ZIP_DEFLATED) as out:
    names = set(source.namelist())
    blobs = {}
    for name in sorted(names):
        if name.endswith('/') or name == 'README.md': continue
        if re.fullmatch(r'(?:_components/betterAuth/)?\w+/(documents|generated_schema)\.jsonl', name):
            path = root / name
            if path.with_name('documents.jsonl').exists(): continue
            with source.open(name) as src, out.open(name, 'w', force_zip64=True) as dst:
                shutil.copyfileobj(src, dst)
        else:
            match = re.fullmatch(r'((?:_components/betterAuth/)?_storage/[a-z0-9]+)(?:\.[a-zA-Z0-9]+)?', name)
            if not match or match[1] in blobs: raise ValueError()
            blobs[match[1]] = name
    for path in sorted(root.rglob('documents.jsonl')):
        out.write(path, path.relative_to(root))
    for prefix in ['_storage/', '_components/betterAuth/_storage/']:
        name = prefix + 'documents.jsonl'
        if name not in names: continue
        path = root / name
        with (path.open('rb') if path.exists() else source.open(name)) as rows:
            for line in rows:
                row = json.loads(line)
                key = prefix + row['_id']
                entry = blobs.pop(key, None)
                digest = hashlib.sha256()
                size = 0
                with (source.open(entry) if entry else (root / key).open('rb')) as src, out.open(entry or key, 'w', force_zip64=True) as dst:
                    while chunk := src.read(1024 * 1024):
                        size += len(chunk)
                        digest.update(chunk)
                        dst.write(chunk)
                if size != row['size'] or base64.b64encode(digest.digest()).decode() != row['sha256']: raise ValueError()
    if blobs: raise ValueError()
`;

export async function publish(directory: string, target: string, output: string) {
  const child = Bun.spawn(["python3", "-I", "-c", pack, resolve(target)], {
    cwd: directory, stdout: "ignore", stderr: "ignore",
  });
  if (await child.exited) throw new Error("Archive verification failed");
  const zip = join(directory, "snapshot.zip");
  await chmod(zip, 0o600);
  await link(zip, output); // Atomic create-only, even if another invocation won the race.
}
