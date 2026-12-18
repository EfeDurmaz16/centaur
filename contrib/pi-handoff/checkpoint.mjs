// Only for private, quiescent demo directories with reviewed synthetic files.
import { createHash } from "node:crypto";
import { lstat } from "node:fs/promises";
import { createRequire } from "node:module";
import { isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";

const dir = process.env.CAPSULE_PI_DIR;
if (!dir || !isAbsolute(dir))
  throw Error(
    "Set CAPSULE_PI_DIR to the built Capsule packages/pi-durable directory",
  );
const entry = join(dir, "dist/index.js");
const { snapshot, restore: restoreFiles } = await import(pathToFileURL(entry));
const { NodeExecutionEnv } = await import(
  pathToFileURL(
    createRequire(entry).resolve("@earendil-works/pi-durable/env/node"),
  )
);

// Capsule names must start with a letter, digit, or underscore. Keep the
// original components visible to its sensitive-name checks, including .pi.
function encode(path) {
  const parts = path.split("/");
  const session =
    path.startsWith("home/.pi/agent/sessions/") && path.endsWith(".jsonl");
  if (
    !(path.startsWith("workspace/") || session) ||
    parts.some(
      (part) =>
        !/^[a-zA-Z0-9_.:-]+$/.test(part) || part === "." || part === "..",
    )
  ) {
    throw Error("Unexpected checkpoint path");
  }
  const encoded = parts
    .map((part) => "_" + part.replaceAll(":", ".colon."))
    .join("/");
  if (decode(encoded) !== path) throw Error("Ambiguous checkpoint path");
  return encoded;
}

function decode(path) {
  if (path === ".") return path;
  return path
    .split("/")
    .map((part) => part.slice(1).replaceAll(".colon.", ":"))
    .join("/");
}

class DemoFiles extends NodeExecutionEnv {
  fileInfo(path, context) {
    return super.fileInfo(decode(path), context);
  }
  async openBinaryReader(path, options, context) {
    if ((await lstat(join(this.cwd, decode(path)))).nlink !== 1)
      throw Error("Linked checkpoint file");
    return super.openBinaryReader(decode(path), options, context);
  }
  writeFile(path, bytes, context) {
    return super.writeFile(decode(path), bytes, context);
  }
}

function digestOf({ metadata, manifest }) {
  const canary = process.env.PI_HANDOFF_CANARY;
  if (!canary || canary.length < 12)
    throw Error("Set a synthetic PI_HANDOFF_CANARY of at least 12 characters");
  const envelope = JSON.stringify({ metadata, manifest });
  if (
    envelope.includes(JSON.stringify(canary).slice(1, -1)) ||
    manifest.files.some(
      (file) =>
        decode(file.path).includes(canary) ||
        Buffer.from(file.base64, "base64").includes(canary),
    )
  ) {
    throw Error("Credential canary in checkpoint");
  }
  return createHash("sha256").update(envelope).digest("hex");
}

export async function capture(root, paths, metadata) {
  if (
    !metadata ||
    typeof metadata !== "object" ||
    Array.isArray(metadata) ||
    "digest" in metadata ||
    !Object.keys(metadata).length ||
    !isDeepStrictEqual(metadata, JSON.parse(JSON.stringify(metadata)))
  ) {
    throw Error("Supply JSON checkpoint metadata without a digest");
  }
  const identity = structuredClone(metadata);
  const manifest = await snapshot(
    new DemoFiles({ cwd: resolve(root) }),
    paths.map(encode),
  );
  const data = { metadata: identity, manifest };
  return { ...data, digest: digestOf(data) };
}

// The caller keeps the expected digest and identity outside the checkpoint.
// Capsule requires an empty destination. Discard that directory on any error.
export async function restore(
  root,
  checkpoint,
  { digest, ...expectedMetadata },
) {
  if (
    !isDeepStrictEqual(expectedMetadata, checkpoint.metadata) ||
    digest !== checkpoint.digest ||
    digest !== digestOf(checkpoint)
  ) {
    throw Error("Checkpoint identity or digest mismatch");
  }
  for (const { path } of checkpoint.manifest.files) {
    if (encode(decode(path)) !== path) throw Error("Invalid checkpoint path");
  }
  await restoreFiles(
    new DemoFiles({ cwd: resolve(root) }),
    checkpoint.manifest,
  );
}
