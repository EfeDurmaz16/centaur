import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { inspect, first, final } from "./turn.mjs";

const execute =
  'set -eu; cd /tmp; umask 077; mkdir pi-run; cd pi-run; tar xzf ../input.tgz; tar xzf pi-linux-x64.tgz; env -i PATH="$PWD/runtime/bin:/usr/bin:/bin" HOME=/tmp PI_BIN="$PWD/runtime/node_modules/.bin/pi" CENTAUR_TARGET="$PWD" node guest.mjs 2>guest.err';

function docker() {
  const run = (...args) =>
    execFileSync("docker", args, { encoding: "utf8", timeout: 60000 });
  const id = run(
    "create",
    "-i",
    "--network",
    "none",
    "--read-only",
    "--user",
    "65534:65534",
    "--tmpfs",
    "/tmp:rw,exec,mode=1777,size=800m",
    "--cap-drop",
    "ALL",
    "--platform",
    "linux/amd64",
    "--entrypoint",
    "/bin/sh",
    process.env.PI_DOCKER_IMAGE,
    "-c",
    "cat > /tmp/input.tgz; " + execute + "; cat result.json",
  ).trim();
  assert.match(id, /^[0-9a-f]{64}$/);
  return {
    async run(input) {
      return execFileSync("docker", ["start", "-ia", id], {
        input,
        timeout: 75000,
        encoding: "utf8",
      });
    },
    async remove() {
      assert.equal(run("rm", "-f", id).trim(), id);
      assert.equal(
        run("ps", "-aq", "--no-trunc", "--filter", "id=" + id).trim(),
        "",
      );
    },
  };
}

export async function openGuest(mode, phase, root, nonce) {
  const dir = join(dirname(root), "transfer-" + phase);
  await mkdir(dir);
  const file = join(root, "workspace/answer.mjs");
  const before = phase === "a" ? {} : await inspect(root);
  const request = {
    phase,
    answer: await readFile(file, "utf8"),
    nonce,
    canary: process.env.PI_HANDOFF_CANARY,
    path: before.path,
    history: before.bytes,
  };
  await writeFile(join(dir, "request.json"), JSON.stringify(request));
  await copyFile(process.env.PI_LINUX_RUNTIME, join(dir, "pi-linux-x64.tgz"));
  await copyFile(process.env.PI_LINUX_HARNESS, join(dir, "harness-server"));
  for (const name of ["guest.mjs", "turn.mjs"])
    await copyFile(join(import.meta.dirname, name), join(dir, name));
  const input = execFileSync(
    "tar",
    [
      ...(process.platform === "darwin"
        ? ["--no-xattrs", "--no-mac-metadata"]
        : []),
      "-czf",
      "-",
      "pi-linux-x64.tgz",
      "harness-server",
      "turn.mjs",
      "guest.mjs",
      "request.json",
    ],
    {
      cwd: dir,
      env: { PATH: process.env.PATH, COPYFILE_DISABLE: "1" },
      maxBuffer: 128 * 1024 * 1024,
    },
  );
  const box =
    mode === "docker"
      ? docker()
      : await (await import("./cloud.mjs")).open(phase, execute);
  return {
    remove: box.remove,
    async run() {
      const result = JSON.parse(await box.run(input));
      assert.match(
        result.path,
        /^home\/\.pi\/agent\/sessions\/[\w.:-]+\.jsonl$/,
      );
      assert.equal(result.answer, phase === "a" ? first : final);
      assert.ok(result.history.length < 1024 * 1024);
      if (phase === "b") {
        assert.equal(result.path, before.path);
        assert.ok(result.history.startsWith(before.bytes));
      }
      await mkdir(join(root, dirname(result.path)), { recursive: true });
      await writeFile(join(root, result.path), result.history);
      await writeFile(file, result.answer);
      assert.equal((await inspect(root)).users, phase === "a" ? 1 : 2);
      return result.path;
    },
  };
}
