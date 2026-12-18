// Independent negative control. A grant withdrawn during the outage must
// stay withdrawn even when the same principal receives a fresh proxy.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
const input = [
  { op: "start" },
  { op: "revoke" },
  { op: "switch" },
  ...["a", "b"].map((worker) => ({ op: "check", worker, action: "write" })),
];
const output = execFileSync(
  join(process.env.CENTAUR_TARGET, "examples/pi_handoff_policy"),
  [process.argv[2]],
  {
    input: input.map((r) => JSON.stringify(r) + "\n").join(""),
    encoding: "utf8",
  },
);
const rows = output
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line));
assert.equal(new Set(rows.map((row) => row.principal)).size, 1);
assert.deepEqual(
  rows.map((row) => row.allowed),
  [true, false, false, false, false],
);
console.log("Revoked before reassignment: both proxies denied");
