# honcho: notes for agents

- **Read [DESIGN.md](DESIGN.md) first.** It is the agreed design (kayg, 2026-11-15). Don't change a decision in it without kayg; when kayg changes one, update DESIGN.md in the same commit.
- **No code before kayg confirms the design.**
- **Never print api keys.** `~/.honcho/config.json` holds them at the top level and under `hosts.*`. Mask every key when you inspect it, not just the top-level one.
- **Measure speed on `kayg@hd02`,** not the perf VMs. Functional tests never assert timings.
- **Live management tests use `hermes-test` only.** `test/live-management.test.ts` is opt-in through `HONCHO_TEST_CONFIG` (a private dotenv path); optional `HONCHO_TEST_ADMIN_FILE` supplies a short-lived admin credential through a private JSON file. Never put either file in the repository. The default test suite uses fakes.

## Checks

Run all three in `honcho/` before a commit: `npx tsc --noEmit`, `npx vitest run`, `bb plugin build`. `test/package.test.ts` allows only the public SDK, zod, node built-ins and the declared test deps. `test/secret-scan.test.ts` scans the whole `honcho/` tree except `node_modules/` and `dist/`, so fixtures must be synthetic.

## Idle-quiet UI

An idle, visible, focused thread view makes about one request every two minutes. Keep it that way:
- Health and each thread's status are pushed by the server (`createStatusPush` in `lib/rpc-server.ts`: "health" and "thread" signals carry the value, sent only when it changed). Don't poll them.
- `useRemote` doesn't poll by default. A `pollMs` is clamped to at least 60 s (`fast` only for short waits the user started), and "activity" signals refetch only when `onActivity` says the signal matters.
- Every timer and signal-driven refetch waits while the page is hidden or the window is blurred (`isActive`, `activeInterval`, `onActive` in `ui/data.ts`); coming back refetches each stale value once.
- One status store for all slots (`ui/use-status.ts`): learning every 2 min, connection test and server every 5 min. `recall.injections` loads when rows mount, a newer message appears, or this thread uploads or recalls.

## Module map

Entry points:
- `server.ts`: the plugin factory. It only wires the slices, in the order below.
- `host.ts`: the one host entry (`experimental_defineHostEntry`). It implements `lib/host-contract.ts` with recall's and harness's host handlers.
- `app.tsx`: the Memory nav page, the thread context card row and section, and the thread segment.
- `hooks/`: the bb-gated Claude Code and Codex hook (shell guard plus node body). `lib/harness/hook-assets.ts` embeds it; regenerate with `node test/harness/gen-assets.mjs`.

Shared (`lib/`):
- `contract.ts`: the service interfaces and the `RpcMethods` map between the server and the UI.
- `settings.ts`: **every** bb setting, in one `bb.settings.define` call, plus `settingsView` (sync and async views handed to the slices). Add a setting here, never in a slice; bb rejects a key defined twice. `PLAIN_SETTING_DESCRIPTORS` holds the plain-words text Memory › Settings shows; `SETTING_DESCRIPTORS` (what bb's plugin settings page shows) appends "Also in Memory › Settings." to each description.
- `settings-service.ts`: `settings.get|set|reset` for Memory › Settings. Each value's source is `config-file`, `bb` or `default` (bb reports effective values only, so a stored value equal to its default reads as `default`). Writes go through the settings handle's `experimental_set` (`null` drops the override); the key only through `keys.replace`, and it is never returned.
- `deps.ts`: `createDeps`: config (file plus setting overrides), the Honcho client, the outbox and the activity log.
- `host-contract.ts`: the merged host contract and `createHostClient`, the plugin's one host client.
- `config.ts`, `honcho-client.ts`, `mapping.ts`, `transform.ts`, `redact.ts`, `outbox.ts`, `activity.ts`: config file reading, the Honcho v3 client, bb-to-Honcho naming, event-to-message transform, redaction, the durable outbox, and the activity ring buffer.
- `rpc-server.ts`: `registerRpc`, the Memory page's RPC. Peers, privacy and connection live here; the rest delegates to the services.
- `keys.ts`: key metadata, tested replacement through the shared secret setting, and one-time minting. Notes never contain credentials; a temporary admin key is never persisted.
- `groups.ts`: groups, scoped recall and a complete, expiring deletion preview. Confirmation rechecks the snapshot and holds capture leases before deleting; the group stays paused. `outbox.ts` stores group pause intervals, shared by capture, recall and backfill.
- `cli.ts`: `registerCli`, `bb honcho status|pause|backfill|harness …`.

Slices (`lib/<slice>/`):
- `capture/`: `createCaptureService`: thread events to Honcho sessions, the switch-over gate, pauses, deletion and the tripwire. It also exports `scopeFor` (the plugin's one scope resolver) and `isDenied`, which backfill and recall reuse.
- `recall/`: `createRecallService`, `registerConfigure` (session-start memory), `registerDispatchPrefetch` (the per-turn search that writes the host's recall cache file), and recall's one host op (`recall.write`). `removals.ts` is the 10 s undo queue for removing and editing memories (Q59): rows live in the outbox db (`pending_removals`), are hidden from every read while they wait, and are deleted by a timer (or at startup when already due). Recall has no scope logic of its own: it reads capture's `knownScope` and asks capture's `scopeFor`.
- `tools/`: `registerTools`, the `honcho_*` agent tools. They share recall's store, so they register after `createRecallService`.
- `harness/`: `createHarnessService` (connect, hand over, per-step undo), `registerProviderEnv`, and the harness host ops. All harness file edits run in the host worker on the thread's machine.
- `server/`: the Honcho server the plugin looks after (Q63-Q70). Every action takes an injected `Runner`; tests use fakes.
  - `ssh.ts`: runs the plugin's fixed scripts (`scripts/*.ts`, String.raw, args as $1..) locally or over `ssh -o BatchMode=yes`. `types.ts`: the shared shapes.
  - `probe.ts` + `scripts/probe.ts`: the read-only probe (layout, units, env names only, disk, queue). As root it also finds a podman server run by another user (`runuser`), and reports the default podman users (`accounts`) and whether a move kept the old services (`podman.nativeKept`). `status.ts`: profile → problems. `logs.ts`: redacted journal tails.
  - `changes.ts`: the change engine (plan, 10 min expiry, typed confirmation, one change per server, live redacted log, automatic rollback, last runs in kv). A plan can be pinned to a named machine (setting up a new server).
  - Handlers: `ops-handlers.ts` (restart, native backup, native upgrade via `honcho-update --run`); `podman.ts` + `podman-changes.ts` (bootstrap, podman upgrade/backup/restore, migrate, migrate-rollback; `podmanUser` picks honcho, else honcho-pod when honcho belongs to something else); `models.ts` + `rotate-keys.ts`, wired by `models-service.ts` (which also owns the 0600 new-keys file).
  - `adopt.ts`: switching bb to a server it set up (address, workspace, server login, then a workspace key through keys.replace; the admin key is read on bb's machine only).
  - `service.ts` (`createServerService`): ties them to the `serverSsh` setting with a 30 s profile cache; also `backups()` and `useNew()`.
  - UI: `ui/server.tsx` (`YourServer`, and `PlanDialog`/`RunLog`/`useServerPlan` for every change), `ui/server-setup.tsx` (Set up a new server, Move to the standard layout, Undo the move, Backups), `ui/server-models.tsx`, `ui/rotate-keys.tsx`.
- `backfill/`: `createBackfillService`: imports past threads at its own rate. It is resumable, and it stops at each switch-over marker.
- `ui/`: the Memory page tabs and the thread card components. `ui/settings.tsx` (`SettingsTab`) is the one settings home: sections server, assistants, privacy, import, advanced (collapsed), composed from `connection.tsx`, `keys.tsx`, `peers.tsx` and `privacy.tsx`. It takes `section` or a `settings/<section>` `subPath`.

## Wiring order (server.ts)

1. `defineSettings(bb)` (the only `settings.define`), `settingsView`, then `await view.ready` so configure and the env resolvers never read before the first settings load (until then the view serves the descriptor defaults: codex gets no bb tools). Then `createDeps(bb, { settings })` and `createHostClient(bb)`.
2. Capture: `createCaptureService(bb, { ...deps, settings: view.capture })`.
3. Recall: `createRecallService` (with `view.recall` and the shared host client), then `registerTools`, `registerConfigure` and `registerDispatchPrefetch`.
4. Harness: `createHarnessService`, then `registerProviderEnv` **once**. bb allows one env resolver per provider per plugin, so this resolver owns `BB_HONCHO`, `HONCHO_CONFIG_*`, `BB_HONCHO_RECALL_DIR` and `BB_HONCHO_HOOK_BUDGET_MS`. Recall contributes no env.
5. Backfill: `createBackfillService` with capture's `scopeFor` and `isDenied`, the privacy patterns, and `backfillMessagesPerMinute`.
6. `createServerService(bb, { runner: runScript, settings: { serverSsh }, handlers })`: nothing reaches the server until a page asks.
7. `registerCli(bb, { capture, backfill, harness })`, then `registerRpc(bb, { capture, recall, harness, backfill, deps, server })`.
8. Start: `capture.listen()` inside the factory, so the event listeners register at load time. The work that talks to Honcho runs as background services, which bb starts only once the generation is live and aborts first on teardown: `capture-reconcile` (startup catch-up: pending deletes, interrupted uploads, every thread's cursor) and `recall-refresh` (the 5 min cache refresh). The stoppers (`capture.stop`, `recall.stop`, `backfill.stop`) go to `bb.onDispose`, which runs them LIFO: backfill, then recall, then capture. A service abort alone never stops a slice, because bb also aborts and restarts a crashed service.
9. Reload overlap: the old generation can still be uploading while the new one catches up. Every capture upload, and every in-flight-marker recovery, runs under a per-thread lease in the outbox db (`leases`: owner = a random id per generation, expiry 60 s, renewed before each POST, released after). A thread whose lease another generation holds is retried 5 s later; a dead generation's lease expires, and the next holder recovers its in-flight marker by listing what landed.

`test/server.test.ts` asserts this registration list. Update it whenever a surface is added.
