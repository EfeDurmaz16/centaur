import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import {
  link,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { capture, restore } from "./checkpoint.mjs";

const answer = "workspace/answer.js";
const session =
  "home/.pi/agent/sessions/--workspace--/2026-01-01T12:00:00Z_thread.jsonl";
const paths = [answer, session];
const metadata = {
  thread: "test",
  session: "pi-test",
  principal: "demo",
  generation: 1,
};
const canary = randomUUID();

async function fixture(t) {
  const previous = process.env.PI_HANDOFF_CANARY;
  process.env.PI_HANDOFF_CANARY = canary;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_HANDOFF_CANARY;
    else process.env.PI_HANDOFF_CANARY = previous;
  });
  const root = await mkdtemp(join(tmpdir(), "pi-checkpoint-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const src = join(root, "src");
  const dst = join(root, "dst");
  await mkdir(dst);
  await mkdir(join(src, dirname(answer)), { recursive: true });
  await mkdir(join(src, dirname(session)), { recursive: true });
  await writeFile(
    join(src, session),
    JSON.stringify({ type: "session", id: metadata.session }) + "\n",
  );
  await writeFile(join(src, answer), "export const answer = 42;\n");
  await writeFile(join(src, "home/.pi/agent/auth.json"), canary);
  return { src, dst };
}

test("only selected files survive source removal and JSON round trip", async (t) => {
  const { src, dst } = await fixture(t);
  const bytes = await Promise.all(
    paths.map((path) => readFile(join(src, path))),
  );
  const checkpoint = await capture(src, paths, metadata);
  const trusted = { ...metadata, digest: checkpoint.digest };
  assert.equal(checkpoint.manifest.files.length, 2);
  await rm(src, { recursive: true });
  await restore(dst, JSON.parse(JSON.stringify(checkpoint)), trusted);
  assert.deepEqual(
    await Promise.all(paths.map((path) => readFile(join(dst, path)))),
    bytes,
  );
  assert.deepEqual(await readdir(join(dst, "home/.pi/agent")), ["sessions"]);
  await assert.rejects(restore(dst, checkpoint, trusted));
});

test("rejects stale metadata, missing digest, changed bytes and substituted manifests before writing", async (t) => {
  const { src, dst } = await fixture(t);
  const checkpoint = await capture(src, paths, metadata);
  const trusted = { ...metadata, digest: checkpoint.digest };
  await assert.rejects(
    restore(dst, checkpoint, { ...trusted, generation: 2 }),
    /mismatch/,
  );
  await assert.rejects(restore(dst, checkpoint, metadata), /mismatch/);
  const tampered = structuredClone(checkpoint);
  tampered.manifest.files[0].base64 = "YWJj";
  await assert.rejects(restore(dst, tampered, trusted), /mismatch/);
  // Even with a matching outer receipt, Capsule must verify its file hashes.
  tampered.digest = createHash("sha256")
    .update(JSON.stringify({ metadata, manifest: tampered.manifest }))
    .digest("hex");
  await assert.rejects(
    restore(dst, tampered, { ...metadata, digest: tampered.digest }),
    /corrupt/,
  );
  await writeFile(join(src, answer), "altered");
  await assert.rejects(
    restore(dst, await capture(src, paths, metadata), trusted),
    /mismatch/,
  );
  assert.deepEqual(await readdir(dst), []);
});

test("rejects path traversal, non-session Pi files, duplicates, symlinks and hardlinks", async (t) => {
  const { src, dst } = await fixture(t);
  for (const path of [
    "/workspace/a",
    "workspace/../a",
    "workspace//a",
    "workspace/./a",
    "workspace/.colon:",
    "home/.pi/agent/auth.json",
  ]) {
    await assert.rejects(capture(src, [path], metadata), /path/);
  }
  await assert.rejects(capture(src, [answer, answer], metadata));
  const checkpoint = await capture(src, paths, metadata);
  await symlink("answer.js", join(src, "workspace/link"));
  await symlink(".", join(src, "workspace/sub"));
  await symlink(dst, join(src, "destination"));
  await assert.rejects(capture(src, ["workspace/link"], metadata));
  await assert.rejects(capture(src, ["workspace/sub/answer.js"], metadata));
  await assert.rejects(
    restore(join(src, "destination"), checkpoint, {
      ...metadata,
      digest: checkpoint.digest,
    }),
  );
  await link(join(src, answer), join(src, "workspace/hard"));
  await assert.rejects(capture(src, paths, metadata), /Linked/);
  assert.deepEqual(await readdir(dst), []);
});

test("refuses credential canary in metadata or selected bytes and fails closed if unset", async (t) => {
  const { src } = await fixture(t);
  await assert.rejects(
    capture(src, paths, { ...metadata, value: canary }),
    /canary/,
  );
  await writeFile(join(src, answer), "before " + canary + " after");
  await assert.rejects(capture(src, paths, metadata), /canary/);
  delete process.env.PI_HANDOFF_CANARY;
  await assert.rejects(capture(src, paths, metadata), /PI_HANDOFF_CANARY/);
});
