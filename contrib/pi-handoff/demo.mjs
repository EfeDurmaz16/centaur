// One trusted host, one synthetic Slack thread. No untrusted input to the helpers.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { lstat, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { capture, restore } from "./checkpoint.mjs";
import { turn, thread, session, initial, final } from "./turn.mjs";

const { runFabric } = await import(
  pathToFileURL(join(process.env.FABRIC_BRIDGE, "run.mjs"))
);
const mode = process.env.PI_HANDOFF_MODE || "local";
assert.ok(["local", "docker", "cloud"].includes(mode));
let active;
async function perform(phase, authorize) {
  if (mode === "local") return turn(root, phase, nonce, authorize);
  const { openGuest } = await import("./linux.mjs");
  active = await openGuest(mode, phase, root, nonce);
  await authorize();
  return active.run();
}
async function removeGuest() {
  if (active) {
    await active.remove();
    active = undefined;
  }
}
const db = process.argv[2];
assert.match(db, /^\/tmp\/pi-db\.[a-zA-Z0-9]+$/);
const root = join(db, "guest");
const answer = "workspace/answer.mjs";
const nonce = randomUUID();
process.env.PI_HANDOFF_CANARY = randomUUID();
const helper = (name) =>
  join(process.env.CENTAUR_TARGET, "examples", "pi_handoff_" + name);
const policy = spawn(helper("policy"), [db], {
  stdio: ["pipe", "pipe", "inherit"],
});
const closed = once(policy, "close");
const replies = createInterface({ input: policy.stdout })[
  Symbol.asyncIterator
]();
let principal;
async function decision(op, allowed, worker, action) {
  policy.stdin.write(JSON.stringify({ op, worker, action }) + "\n");
  const row = await replies.next();
  assert.ok(!row.done);
  const result = JSON.parse(row.value);
  assert.equal(typeof result.allowed, "boolean");
  if (allowed !== undefined) assert.equal(result.allowed, allowed, op);
  if (!principal) {
    assert.ok(result.principal);
    principal = result.principal;
  }
  assert.equal(result.principal, principal);
  return result.allowed;
}
function assign(worker) {
  const row = JSON.parse(
    execFileSync(helper("session"), [db, worker, principal], {
      encoding: "utf8",
    }),
  );
  assert.deepEqual(row, { thread, harness: "pi", sandbox: worker, principal });
}
async function verifyPatch() {
  const fresh = join(db, "clean");
  await mkdir(fresh);
  const git = (...args) => execFileSync("git", args, { cwd: fresh });
  git("init", "-q");
  const file = join(fresh, "answer.mjs");
  await writeFile(file, initial);
  git("add", "answer.mjs");
  const result = await readFile(join(root, answer), "utf8");
  assert.equal(result, final);
  await writeFile(file, result);
  const patch = git("diff", "--no-ext-diff", "--", "answer.mjs");
  assert.ok(patch.length);
  await writeFile(join(db, "change.patch"), patch);
  git("restore", "answer.mjs");
  git("apply", "--check", "../change.patch");
  git("apply", "../change.patch");
  assert.equal(await readFile(file, "utf8"), final);
  for (const cwd of [join(root, "workspace"), fresh]) {
    execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        "import assert from 'node:assert/strict'; import {add,twice} from './answer.mjs'; assert.equal(add(5,3),8); assert.equal(twice(7),14);",
      ],
      { cwd },
    );
  }
}
let checkpoint, original, started, restored, finished;

let uploads = 0;
// Model a Slack upload as an exclusive local file. Only this trusted host
// resolves a worker, selects a channel and owns the idempotency key.
async function upload(worker, action) {
  const allowed = await decision("check", undefined, worker, action);
  if (!allowed) return "denied";
  const key = thread + "/first";
  try {
    await writeFile(join(db, "upload"), key, { flag: "wx" });
    uploads++;
    return "created";
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    assert.equal(await readFile(join(db, "upload"), "utf8"), key);
    return "duplicate";
  }
}
try {
  await decision("start", true);
  assign("a");
  const metadata = { thread, session, principal, generation: 1 };
  const report = await runFabric({
    async start(_, { assertCurrent }) {
      original = assertCurrent;
      assert.equal(assertCurrent(), 1);
      await mkdir(join(root, "workspace"), { recursive: true });
      await writeFile(join(root, answer), initial);
      assert.equal(await upload("a", "deny"), "denied");
      const path = await perform("a", async () => {
        assert.equal(assertCurrent(), 1);
        await decision("check", true, "a", "write");
      });
      assert.equal(assertCurrent(), 1);
      assert.equal(await upload("a", "write"), "created");
      checkpoint = await capture(root, [answer, path], metadata);
      const receipt = {
        sourceGone: true,
        digest: checkpoint.digest,
        ...metadata,
      };
      checkpoint = JSON.parse(JSON.stringify(checkpoint));
      const proof = join(db, "proof");
      await mkdir(proof);
      await restore(proof, checkpoint, { ...metadata, digest: receipt.digest });
      for (const name of [answer, path]) {
        assert.ok(
          (await readFile(join(proof, name))).equals(
            await readFile(join(root, name)),
          ),
        );
      }
      await rm(proof, { recursive: true });
      assert.equal(assertCurrent(), 1);
      started = performance.now();
      await removeGuest();
      if (mode !== "local")
        await rm(join(db, "transfer-a"), { recursive: true });
      await rm(root, { recursive: true });
      await assert.rejects(lstat(root), { code: "ENOENT" });
      return receipt;
    },
    async resume(receipt, { assertCurrent }) {
      assert.equal(assertCurrent(), 2);
      assert.throws(original);
      await decision("switch", true);
      assert.equal(await upload("a", "write"), "denied");
      assert.equal(await upload("b", "deny"), "denied");
      await decision("check", true, "b", "write");
      assign("b");
      assert.deepEqual(receipt, {
        sourceGone: true,
        digest: checkpoint.digest,
        ...metadata,
      });
      await mkdir(root);
      await restore(root, checkpoint, { ...metadata, digest: receipt.digest });
      restored = performance.now();
      await perform("b", async () => {
        assert.equal(assertCurrent(), 2);
        await decision("check", true, "b", "write");
      });
      finished = performance.now();
      assert.equal(assertCurrent(), 2);
      assert.equal(await upload("b", "write"), "duplicate");
      assert.equal(uploads, 1);
      assert.equal(
        await readFile(join(db, "upload"), "utf8"),
        thread + "/first",
      );
      await decision("revoke", false);
      assert.equal(await upload("b", "write"), "denied");
      await verifyPatch();
      await removeGuest();
      return { patch: "passed" };
    },
  });
  assert.ok(report.cleaned);
  console.log(
    JSON.stringify({
      mode,
      thread,
      session,
      attempts: report.attempts.map((a) => a.status),
      grants: "allowed, denied, stale denied, revoked denied",
      uploads,
      patch: report.result.patch,
      hostRestoreMs: Math.round(restored - started),
      throughTurnBMs: Math.round(finished - started),
    }),
  );
} finally {
  policy.stdin.end();
  await removeGuest();
  assert.deepEqual(await closed, [0, null]);
}
