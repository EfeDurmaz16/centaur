# Resume one Centaur Pi session after sandbox deletion

**One live E2B to Daytona handoff passed on December 18, 2026.** Pi fixed addition on E2B. After E2B confirmed deletion with HTTP 404, a new Pi process on Daytona finished the second edit in the same Centaur thread and Pi session. The combined patch passed in a clean Git checkout. Both providers returned 404 after cleanup.

The two sandboxes ran Centaur's real Pi harness. A deterministic model fixture supplied the tool calls. The host checked Centaur's current upload permissions against PostgreSQL, rejected the old proxy and recorded a single simulated upload. No live Slack or inference calls were made.

[Run output](cloud-run.txt) · [Test driver](demo.mjs) · [Permission checks](../../crates/centaur-iron-control/examples/pi_handoff_policy.rs) · [Scope and limits](#what-the-checks-cover)

## Where the 21.91 seconds went

The clock starts when the host requests E2B deletion and stops after receiving the second completed turn. One observation, with a cold destination.

| Stage | Elapsed |
| --- | ---: |
| E2B deletion and authenticated 404 | 724 ms |
| Reassignment and verified host restore after deletion | 569 ms |
| Daytona provisioning | 11,827 ms |
| Identity and isolation checks | 449 ms |
| Upload of Linux runtime, harness and inputs | 3,116 ms |
| Guest extraction, startup and Pi turn | 3,586 ms |
| Result download | 131 ms |
| Other host work, including packaging, by subtraction | 1,509 ms |
| **Total** | **21,911 ms** |

Host staging was ready at 1,293 ms. This excludes provisioning the next guest. The initial E2B upload (22,218 ms) occurred before the handoff. Patch replay and final Daytona deletion (3,227 ms for deletion) occurred afterward.

## Reproduce locally

Use Node 24, npm, pnpm 10.32.1, Git, the Centaur Rust toolchain, PostgreSQL 16 binaries on PATH and the Fabric v0.3.0 binary. Run as an unprivileged user from this Centaur checkout. Only the setup commands need internet access. No Slack, model or cloud credentials are required.

```sh
cargo build --locked -p harness-server
cargo build --locked -p centaur-session-sqlx -p centaur-iron-control \
  --example pi_handoff_session --example pi_handoff_policy
export FABRIC_BIN="$(command -v fabric)"
"$FABRIC_BIN" --version

deps=$(mktemp -d /tmp/pi-deps.XXXXXXXX)
git clone https://github.com/EfeDurmaz16/fabric "$deps/fabric"
git -C "$deps/fabric" checkout c29be00453773ac7596a9b44e53b35db2f29e51a
export FABRIC_BRIDGE="$deps/fabric/examples/pi-durable/bridge"
git clone https://github.com/EfeDurmaz16/capsule "$deps/capsule"
git -C "$deps/capsule" checkout 49fd1838abafb0e2c477f112dffb10485509f6bf
(cd "$deps/capsule" && pnpm install --frozen-lockfile && pnpm --filter '@capsule-sdk/pi-durable...' run build)
export CAPSULE_PI_DIR="$deps/capsule/packages/pi-durable"
npm install --prefix "$deps" --ignore-scripts --save-exact @earendil-works/pi-coding-agent@1.10.0
export PI_BIN="$deps/node_modules/.bin/pi"
node --test contrib/pi-handoff/*.test.mjs
./contrib/pi-handoff/run.sh
```

Keep Pi under a neutral temporary path. Pi can record the install path in the transcript. Capsule rejects personal home paths. The first turn may warn that the requested session does not exist yet. The second must append to that exact session.

## Two disposable Linux guests

Build a Linux x64 harness from this same checkout. On x64 Linux with musl tools and the Rust musl target installed, run the following. If cross compiling, copy only the resulting static executable to the test host.

```sh
CC_x86_64_unknown_linux_musl=musl-gcc CARGO_PROFILE_DEV_DEBUG=0 \
  RUSTFLAGS="--remap-path-prefix=$HOME=/local -C strip=symbols" \
  cargo build --locked -p harness-server --target x86_64-unknown-linux-musl
export PI_LINUX_HARNESS="$PWD/target/x86_64-unknown-linux-musl/debug/harness-server"
```

Build a clean guest bundle from the host lockfile. Never package your own Pi home, npm configuration or session directory.

```sh
(
  set -eu
  cd "$deps"
  mkdir runtime
  cp package.json package-lock.json runtime/
  npm ci --prefix runtime --os=linux --cpu=x64 --libc=glibc --ignore-scripts
  archive=node-v24.19.0-linux-x64.tar.xz
  curl -fsSLO "https://nodejs.org/dist/v24.19.0/$archive"
  echo "14b342e71204f811bde6153be8e04b62aef63c236fef92b55f9c83154b409647  $archive" | shasum -a 256 -c -
  tar -xJf "$archive" -C runtime --strip-components 1 \
    node-v24.19.0-linux-x64/bin/node node-v24.19.0-linux-x64/LICENSE
  COPYFILE_DISABLE=1 tar -czf pi-linux-x64.tgz runtime
)
export PI_LINUX_RUNTIME="$deps/pi-linux-x64.tgz"
export PI_DOCKER_IMAGE=node:22-bookworm
PI_HANDOFF_MODE=docker ./contrib/pi-handoff/run.sh
```

The image must provide an amd64 glibc shell, tar and gzip. Docker runs each guest without external networking, as UID 65534 with a read-only root and temporary storage. The host deletes A by ID and checks Docker no longer lists it before creating B.

## Optional cloud test

Only run with adequate free credits and paid fallback disabled on both accounts. This uses one E2B base sandbox followed by one ephemeral Daytona guest, each with a requested five minute lifetime. The confirmation flag is an operator assertion. It cannot enforce provider billing. The host uploads a Linux runtime and the synthetic fixture. A server side image cache may outlive the sandbox.

Set PI_PROVIDER_FILE to a private, owner-only file with mode 0600 containing only E2B_API_KEY and DAYTONA_API_KEY as raw NAME=value lines. Clear provider environment overrides. Reuse the Linux bundle above.

```sh
PI_HANDOFF_MODE=cloud PI_FREE_CONFIRMED=yes ./contrib/pi-handoff/run.sh
```

Require both authenticated GET 404 checks, the permission checks and a passing patch before reporting success. On ambiguous creation or cleanup, inspect the reported owner label in the provider console before retrying.

## What the checks cover

1. A disposable Unix socket PostgreSQL cluster holds a single Centaur PgSessionStore row and an IronControl principal. The fixture loads only the needed session migrations. Worker labels a and b identify the two serial assignments.
2. Centaur's harness-server runs Pi 1.10.0 in RPC mode. The local model fixture emits deterministic tool calls. Pi performs both writes. The fixture checks the random marker in the actual second request and verifies a single JSONL header, unchanged prefix and two user turns.
3. Capsule captures only answer.mjs and that JSONL. The host restores and compares both files before deleting A. The checkpoint stays in host memory. Fabric checkpoints a receipt containing its digest and identifiers. Four local Fabric daemons exercise runner loss and reassignment. The host verifies generation 2 before B runs.
4. The trusted host checks the actual proxy token hash, principal binding and effective Centaur upload channel list. The old proxy is removed. Both workers are denied on an unrelated channel. A separate negative control revokes the grant before switching and requires both proxies to fail. One synthetic upload is an exclusive local file creation. A replay returns duplicate. No Slack traffic is sent.
5. The host checks the expected source bytes, runs both assertions, applies the generated Git patch to a clean initial file and repeats both assertions.

This is a handoff between completed turns. It does not exercise production Slack ingress, HTTP proxy middleware, the full workflow service, model inference, host failure or arbitrary side effect recovery. Only a synthetic model credential reaches Pi. The canary check and file allowlist are fixture safeguards, not a general secret scanner.

## Local evidence

On 2026-12-18 the code patch applied cleanly to Centaur 5672b142. Both modes passed once in this clean replay with Node 24.19.0, PostgreSQL 16.14 and Fabric 0.3.0. The Docker run used an existing local glibc image on Apple Silicon. The unit tests use mocked HTTP responses for provider errors. The separate cloud run above used real provider APIs.

```text
Node tests 7 passed (4 checkpoint, 3 cloud safety)
Revoked before reassignment: both proxies denied
local   hostRestoreMs=424 throughTurnBMs=653
docker  hostRestoreMs=582 throughTurnBMs=5690
Both    attempts=[superseded,succeeded] uploads=1 patch=passed
```

Both clocks start immediately before removing A. The first stops at verified host staging, before provisioning B. The second includes provisioning, copying the runtime, Pi startup and completing the second turn. Neither includes the final Git replay or cleanup. Single observations do not estimate tail latency.
