// This file runs inside each disposable Linux guest. No provider keys enter it.
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { inspect, turn } from "./turn.mjs";

const { phase, answer, path, history, nonce, canary } = JSON.parse(
  await readFile("request.json", "utf8"),
);
process.env.PI_HANDOFF_CANARY = canary;
const root = "/tmp/pi-guest";
await mkdir(root);
await mkdir(join(root, "workspace"));
const file = join(root, "workspace/answer.mjs");
await writeFile(file, answer);
if (phase === "b") {
  assert.match(path, /^home\/\.pi\/agent\/sessions\/[\w.:-]+\.jsonl$/);
  await mkdir(join(root, dirname(path)), { recursive: true });
  await writeFile(join(root, path), history);
  assert.equal((await inspect(root)).bytes, history);
}
assert.equal(await readFile(file, "utf8"), answer);
await turn(root, phase, nonce, async () => {
  // No external access. This fixture can only write its own answer.mjs.
  assert.equal(await readFile(file, "utf8"), answer);
});
const after = await inspect(root);
const output = {
  path: after.path,
  history: after.bytes,
  answer: await readFile(file, "utf8"),
};
await writeFile("result.json", JSON.stringify(output), { flag: "wx" });
