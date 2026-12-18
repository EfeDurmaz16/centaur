import assert from "node:assert/strict";
import test from "node:test";
import { open, verify } from "./cloud.mjs";

test("requires explicit credit confirmation before using credentials", async (t) => {
  const previous = process.env.PI_FREE_CONFIRMED;
  delete process.env.PI_FREE_CONFIRMED;
  t.after(() => {
    if (previous !== undefined) process.env.PI_FREE_CONFIRMED = previous;
  });
  await assert.rejects(open("a", ""), /Check both accounts/);
});

for (const e2b of [true, false]) {
  test(
    (e2b ? "E2B" : "Daytona") +
      " requires positive identity before teardown and 404 after it",
    async (t) => {
      const id = "fixture-id";
      const url =
        (e2b
          ? "https://api.e2b.app/sandboxes/"
          : "https://app.daytona.io/api/sandbox/") + id;
      let status = 200,
        observed = id;
      t.mock.method(globalThis, "fetch", async (address, opts) => {
        assert.equal(address, url);
        assert.equal(opts.redirect, "error");
        return Response.json(
          { [e2b ? "sandboxID" : "id"]: observed },
          { status },
        );
      });
      await verify(e2b, id, "test", false);
      observed = "other";
      await assert.rejects(verify(e2b, id, "test", false));
      for (status of [401, 403, 500])
        await assert.rejects(verify(e2b, id, "test", true));
      status = 404;
      await assert.rejects(verify(e2b, id, "test", false));
      await verify(e2b, id, "test", true);
    },
  );
}
