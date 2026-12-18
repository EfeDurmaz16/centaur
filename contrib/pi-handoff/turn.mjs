// Synthetic model transport only. Pi, its file tool and Centaur's RPC adapter are real.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { createInterface } from "node:readline";

export const thread = "slack:demo:100.001";
export const session = "centaur-slack-demo-100.001";
export const initial =
  "export const add = (a, b) => a - b;\nexport const twice = x => x;\n";
export const first = initial.replace("a - b", "a + b");
export const final = first.replace("=> x;", "=> x * 2;");

function stream(res, model, n, text, tool) {
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  function send(type, data) {
    res.write(
      "event: " +
        type +
        "\ndata: " +
        JSON.stringify({ type, ...data }) +
        "\n\n",
    );
  }
  send("message_start", {
    message: {
      id: "msg_" + n,
      type: "message",
      role: "assistant",
      content: [],
      model,
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 0 },
    },
  });
  send("content_block_start", {
    index: 0,
    content_block: tool
      ? { type: "tool_use", id: "toolu_" + n, name: "write", input: {} }
      : { type: "text", text: "" },
  });
  send("content_block_delta", {
    index: 0,
    delta: tool
      ? {
          type: "input_json_delta",
          partial_json: JSON.stringify({ path: "answer.mjs", content: text }),
        }
      : { type: "text_delta", text },
  });
  send("content_block_stop", { index: 0 });
  send("message_delta", {
    delta: { stop_reason: tool ? "tool_use" : "end_turn", stop_sequence: null },
    usage: { output_tokens: 10 },
  });
  send("message_stop", {});
  res.end();
}

export async function inspect(root) {
  const dir = "home/.pi/agent/sessions";
  const files = (await readdir(join(root, dir), { recursive: true })).filter(
    (f) => f.endsWith(".jsonl"),
  );
  assert.equal(files.length, 1);
  const path = join(dir, files[0]);
  const bytes = await readFile(join(root, path), "utf8");
  const rows = bytes
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(rows[0].type, "session");
  assert.equal(rows[0].id, session);
  assert.equal(rows.filter((r) => r.type === "session").length, 1);
  return {
    path,
    bytes,
    users: rows.filter((r) => r.message?.role === "user").length,
  };
}

export async function turn(root, phase, nonce, authorize) {
  assert.ok(["a", "b"].includes(phase));
  const a = phase === "a";
  const home = join(root, "home"),
    cwd = join(root, "workspace");
  const agent = join(home, ".pi", "agent");
  await mkdir(agent, { recursive: true });
  const goal = a
    ? "Fix add only. Remember this marker " + nonce
    : "Finish twice using the previous turn.";
  const marker = "Saved addition " + nonce;
  const content = a ? first : final;
  const file = join(cwd, "answer.mjs");
  const before = a ? undefined : await inspect(root);
  let count = 0,
    failure;
  const model = createServer(async (req, res) => {
    try {
      assert.equal(req.method, "POST");
      assert.ok(req.url.startsWith("/v1/messages"));
      let data = "";
      for await (const chunk of req) data += chunk;
      const { messages, model: id, tools } = JSON.parse(data);
      const history = JSON.stringify(messages);
      assert.ok(history.includes(goal));
      if (!a) {
        assert.ok(
          history.includes(marker),
          "Pi lost the previous assistant response",
        );
        assert.ok(
          history.includes("Fix add only. Remember this marker " + nonce),
        );
      }
      assert.ok(tools.some((t) => t.name === "write"));
      assert.ok(++count <= 2);
      if (count === 1) {
        assert.equal(await readFile(file, "utf8"), a ? initial : first);
        await authorize();
        stream(res, id, phase, content, true);
      } else {
        assert.ok(history.includes("tool_result"));
        assert.equal(await readFile(file, "utf8"), content);
        stream(res, id, phase + "done", a ? marker : "Finished twice.", false);
      }
    } catch (error) {
      failure = error;
      res.writeHead(400);
      res.end();
    }
  });
  model.listen(0, "127.0.0.1");
  await once(model, "listening");
  let child, closed;
  try {
    const baseUrl = "http://127.0.0.1:" + model.address().port;
    await writeFile(
      join(agent, "models.json"),
      JSON.stringify({ providers: { anthropic: { baseUrl } } }),
    );
    await writeFile(
      join(agent, "settings.json"),
      JSON.stringify({ retry: { enabled: false } }),
    );
    child = spawn(join(process.env.CENTAUR_TARGET, "harness-server"), ["pi"], {
      cwd,
      stdio: ["pipe", "pipe", "inherit"],
      env: {
        HOME: home,
        PATH: process.env.PATH,
        PI_OFFLINE: "1",
        PI_SKIP_VERSION_CHECK: "1",
        PI_CODING_AGENT_SESSION_DIR: join(agent, "sessions"),
        CENTAUR_PI_BIN: process.env.PI_BIN,
        ANTHROPIC_BASE_URL: baseUrl,
        ANTHROPIC_API_KEY: process.env.PI_HANDOFF_CANARY,
        CENTAUR_PI_MODEL: "anthropic/claude-sonnet-4-6",
      },
      timeout: 30000,
    });
    closed = once(child, "close");
    const lines = createInterface({ input: child.stdout });
    child.stdin.write(
      JSON.stringify({
        type: "user",
        thread_key: thread,
        message: { role: "user", content: [{ type: "text", text: goal }] },
      }) + "\n",
    );
    let completed = false;
    for await (const line of lines) {
      const event = JSON.parse(line);
      if (event.method === "turn/completed") {
        if (failure) throw failure;
        assert.equal(
          event.params.turn.status,
          "completed",
          JSON.stringify(event.params.turn.error),
        );
        completed = true;
        break;
      }
    }
    if (failure) throw failure;
    assert.ok(completed);
    assert.equal(count, 2);
    child.stdin.end();
    assert.deepEqual(await closed, [0, null]);
    const after = await inspect(root);
    if (before) {
      assert.equal(after.path, before.path);
      assert.ok(after.bytes.startsWith(before.bytes));
    }
    assert.equal(after.users, a ? 1 : 2);
    return after.path;
  } finally {
    if (child?.exitCode === null) child.kill();
    await closed;
    model.closeAllConnections();
    model.close();
  }
}
