/**
 * TEMPORARY Construct patch tests — remove together with
 * `constructAntigravityUsageLimits.ts` once upstream T3 Code restores official
 * Antigravity usage limits (see patches/README.md).
 */

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUsageLimits,
} from "@t3tools/contracts";
import type { ServerProviderDraft } from "@t3tools/provider-core/server/snapshotProbe";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  collectLimitAccounts,
  displayLimitWindows,
  exhaustedUsageWindow,
} from "@t3tools/shared/usageLimits";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  antigravityCliUsageWindows,
  antigravityOutputShowsModelTurn,
  makeConstructAntigravityUsageProbe,
  makeConstructAntigravityUsageTracker,
} from "./constructAntigravityUsageLimits.ts";

const SAMPLE_USAGE_STDOUT = JSON.stringify({
  conversation_id: "",
  status: "SUCCESS",
  duration_seconds: 0,
  num_turns: 0,
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            {
              id: "gemini-weekly",
              name: "Weekly Limit Remaining",
              description: "You have used some of your weekly limit.",
              window: "weekly",
              remaining_fraction: 0.8182181119918823,
              reset_time: "2026-12-03T09:37:26Z",
            },
            {
              id: "gemini-5h",
              name: "Five Hour Limit Remaining",
              description: "You have used some of your 5-hour limit.",
              window: "5h",
              remaining_fraction: 0.5849005579948425,
              reset_time: "2026-11-27T00:37:26Z",
            },
            {
              id: "gemini-disabled",
              name: "Unmetered",
              window: "weekly",
              remaining_fraction: 1,
              disabled: true,
            },
          ],
        },
        {
          name: "Claude and GPT models",
          buckets: [
            {
              id: "3p-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 1,
              reset_time: "1970-01-01T00:00:00Z",
            },
            {
              id: "3p-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 1,
              reset_time: "1970-01-01T00:00:00Z",
            },
          ],
        },
      ],
    },
  },
});

function makeMockHandle(input: {
  readonly stdout?: string;
  readonly stderr?: string;
  readonly exitCode?: number;
  readonly onKill?: () => void;
}): ChildProcessSpawner.ChildProcessHandle {
  const encoder = new TextEncoder();
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(42),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(input.exitCode ?? 0)),
    isRunning: Effect.succeed(false),
    kill: () =>
      Effect.sync(() => {
        input.onKill?.();
      }),
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: input.stdout ? Stream.make(encoder.encode(input.stdout)) : Stream.empty,
    stderr: input.stderr ? Stream.make(encoder.encode(input.stderr)) : Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

describe("antigravityCliUsageWindows", () => {
  it("maps agy /usage JSON output into native Antigravity windows with pace durations", () => {
    const requestedAt = Date.parse("2026-11-26T21:54:00.000Z");
    const windows = antigravityCliUsageWindows(
      `startup notice\n${SAMPLE_USAGE_STDOUT}\n`,
      requestedAt,
    );
    expect(windows).toBeDefined();
    expect(windows).toHaveLength(4);
    expect(windows?.[0]).toEqual({
      id: "gemini-weekly",
      label: "Gemini · Weekly",
      kind: "weekly",
      usedPercent: (1 - 0.8182181119918823) * 100,
      resetsAt: "2026-12-03T09:37:26.000Z",
      windowDurationMins: 10_080,
    });
    expect(windows?.[1]).toEqual({
      id: "gemini-5h",
      label: "Gemini · 5-hour",
      kind: "session",
      usedPercent: (1 - 0.5849005579948425) * 100,
      resetsAt: "2026-11-27T00:37:26.000Z",
      windowDurationMins: 300,
    });
    // Epoch-zero sentinel timestamps on full 100% pools are omitted.
    expect(windows?.[2]).toEqual({
      id: "3p-weekly",
      label: "Claude & GPT (shared) · Weekly",
      kind: "weekly",
      usedPercent: 0,
      windowDurationMins: 10_080,
    });
    expect(windows?.[3]).toEqual({
      id: "3p-5h",
      label: "Claude & GPT (shared) · 5-hour",
      kind: "session",
      usedPercent: 0,
      windowDurationMins: 300,
    });
  });

  it("omits rolling full-window reset timestamps on untouched pools", () => {
    const requestedAt = Date.parse("2026-11-26T22:00:00.000Z");
    const stdout = JSON.stringify({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini Argon",
              buckets: [
                {
                  id: "gemini-argon-5h",
                  window: "5h",
                  remaining_fraction: 1,
                  reset_time: "2026-11-27T03:00:00.000Z",
                },
              ],
            },
          ],
        },
      },
    });
    expect(antigravityCliUsageWindows(stdout, requestedAt)).toEqual([
      {
        id: "gemini-argon-5h",
        label: "Gemini Argon · 5-hour",
        kind: "session",
        usedPercent: 0,
        windowDurationMins: 300,
      },
    ]);
  });

  it("detects billed model turn envelopes so the probe can latch off", () => {
    expect(antigravityOutputShowsModelTurn(SAMPLE_USAGE_STDOUT)).toBe(false);
    expect(
      antigravityOutputShowsModelTurn(
        JSON.stringify({ status: "SUCCESS", num_turns: 1, conversation_id: "conv-1" }),
      ),
    ).toBe(true);
    expect(
      antigravityOutputShowsModelTurn(
        JSON.stringify({ status: "SUCCESS", num_turns: 0, conversation_id: "conv-2" }),
      ),
    ).toBe(true);
  });
});

describe("shared Antigravity usageLimits integration", () => {
  it("matches exhausted Antigravity pools to model families", () => {
    const now = Date.parse("2026-11-26T22:00:00.000Z");
    const providerWith = (ids: ReadonlyArray<string>): ServerProvider => ({
      instanceId: ProviderInstanceId.make("antigravity"),
      driver: ProviderDriverKind.make("antigravity"),
      displayName: "Antigravity",
      showInteractionModeToggle: false,
      supportedRuntimeModes: ["full-access"],
      enabled: true,
      installed: true,
      version: "1.5.21",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-11-26T22:00:00.000Z",
      models: [],
      slashCommands: [],
      skills: [],
      usageLimits: {
        checkedAt: "2026-11-26T22:00:00.000Z",
        windows: ids.map((id) => ({
          id,
          kind: "weekly",
          label: id,
          usedPercent: 100,
        })),
      },
    });

    expect(
      exhaustedUsageWindow(providerWith(["gemini-weekly"]), now, "claude-opus-5-5"),
    ).toBeUndefined();
    expect(exhaustedUsageWindow(providerWith(["3p-weekly"]), now, "claude-opus-5-5")?.id).toBe(
      "3p-weekly",
    );
    expect(
      exhaustedUsageWindow(providerWith(["gemini-weekly"]), now, "antigravity-default")?.id,
    ).toBe("gemini-weekly");
  });

  it("orders Gemini windows before shared Claude/GPT windows and 5h before weekly", () => {
    const windows = displayLimitWindows({
      driver: ProviderDriverKind.make("antigravity"),
      accounts: [],
      windows: [
        {
          id: "3p-weekly",
          kind: "weekly",
          label: "Claude & GPT (shared) · Weekly",
          members: [],
          columns: [],
          remainingPercent: 100,
          usedPercent: 0,
          pace: null,
          resets: [],
        } as never,
        {
          id: "gemini-weekly",
          kind: "weekly",
          label: "Gemini · Weekly",
          members: [],
          columns: [],
          remainingPercent: 80,
          usedPercent: 20,
          pace: null,
          resets: [],
        } as never,
        {
          id: "3p-5h",
          kind: "session",
          label: "Claude & GPT (shared) · 5-hour",
          members: [],
          columns: [],
          remainingPercent: 100,
          usedPercent: 0,
          pace: null,
          resets: [],
        } as never,
        {
          id: "gemini-5h",
          kind: "session",
          label: "Gemini · 5-hour",
          members: [],
          columns: [],
          remainingPercent: 60,
          usedPercent: 40,
          pace: null,
          resets: [],
        } as never,
      ],
    });
    expect(windows.map((w) => w.id)).toEqual([
      "gemini-5h",
      "gemini-weekly",
      "3p-5h",
      "3p-weekly",
    ]);
  });
});

describe("makeConstructAntigravityUsageProbe", () => {
  it.effect("returns unsupported without spawning for API key auth methods", () =>
    Effect.gen(function* () {
      let spawns = 0;
      const spawner = ChildProcessSpawner.make(() => {
        spawns++;
        return Effect.succeed(makeMockHandle({ stdout: SAMPLE_USAGE_STDOUT }));
      });
      const probe = yield* makeConstructAntigravityUsageProbe({
        authMethod: "gemini-api-key",
        baseEnv: {},
        resolveExecutable: Effect.succeed({
          executablePath: "/usr/bin/agy",
          source: "managed",
          version: "1.5.21",
          managedVersionDirectory: null,
        }),
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Layer.succeed(HostProcess.Platform, "linux"),
          ),
        ),
      );
      const limits = yield* probe.probe;
      expect(limits.unavailable?.reason).toBe("unsupported");
      expect(spawns).toBe(0);
    }),
  );

  it.effect(
    "reads limits via agy -p /usage, strips sensitive env vars, and caches within TTL",
    () =>
      Effect.gen(function* () {
        const calls: Array<{
          readonly command: string;
          readonly args: ReadonlyArray<string>;
          readonly env: Record<string, string | undefined>;
        }> = [];
        const spawner = ChildProcessSpawner.make((command) => {
          if (command._tag !== "StandardCommand") return Effect.die("Expected StandardCommand");
          calls.push({
            command: command.command,
            args: command.args.map(String),
            env: (command.options.env ?? {}) as Record<string, string | undefined>,
          });
          return Effect.succeed(makeMockHandle({ stdout: SAMPLE_USAGE_STDOUT }));
        });
        const usage = yield* makeConstructAntigravityUsageProbe({
          authMethod: "oauth-personal",
          profileDirectory: "/tmp/t3-profile-no-token",
          baseEnv: {
            PATH: "/usr/bin",
            HOME: "/home/user",
            GEMINI_API_KEY: "secret",
            SSH_CONNECTION: "127.0.0.1 0 127.0.0.1 0",
            SSH_AUTH_SOCK: "/tmp/ssh-agent.sock",
            ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:9999",
          },
          resolveExecutable: Effect.succeed({
            executablePath: "/opt/agy",
            source: "managed",
            version: "1.5.21",
            managedVersionDirectory: null,
          }),
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              NodeServices.layer,
              NodeCrypto.layer,
              Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
              Layer.succeed(HostProcess.Platform, "linux"),
            ),
          ),
        );
        const first = yield* usage.probe;
        expect(first.unavailable).toBeUndefined();
        expect(first.windows.map((w) => w.id)).toEqual([
          "3p-5h",
          "gemini-5h",
          "3p-weekly",
          "gemini-weekly",
        ]);
        expect(calls).toHaveLength(1);
        expect(calls[0]?.args).toEqual([
          "-p",
          "/usage",
          "--output-format",
          "json",
          "--print-timeout",
          "20s",
          "--log-file",
          "/dev/null",
        ]);
        expect(calls[0]?.env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe("true");
        expect(calls[0]?.env.BROWSER).toBe("none");
        expect(calls[0]?.env.HOME).toBe("/home/user");
        expect(calls[0]?.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBeUndefined();
        expect(calls[0]?.env.GEMINI_HOME).toBe("/tmp/t3-profile-no-token");
        expect(calls[0]?.env.GEMINI_API_KEY).toBeUndefined();
        expect(calls[0]?.env.SSH_CONNECTION).toBeUndefined();
        expect(calls[0]?.env.SSH_AUTH_SOCK).toBeUndefined();
        expect(calls[0]?.env.ANTIGRAVITY_LS_ADDRESS).toBeUndefined();

        // Subsequent probe within cache TTL does not respawn agy.
        const second = yield* usage.probe;
        expect(second).toEqual(first);
        expect(calls).toHaveLength(1);

        // Clearing cache allows a fresh read.
        yield* usage.clear;
        yield* usage.probe;
        expect(calls).toHaveLength(2);
      }),
  );

  it.effect(
    "isolates HOME and copies the instance file token when the T3 profile holds one",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const profileDirectory = yield* fs.makeTempDirectoryScoped({
            prefix: "t3-ag-profile-",
          });
          const acpDir = path.join(profileDirectory, "antigravity-acp");
          yield* fs.makeDirectory(acpDir, { recursive: true });
          yield* fs.writeFileString(path.join(acpDir, "antigravity-oauth-token"), "opaque-token");

          let observedHome: string | undefined;
          let observedUserProfile: string | undefined;
          let observedForceFile: string | undefined;
          let copiedTokenExisted = false;
          const spawner = ChildProcessSpawner.make((command) =>
            Effect.gen(function* () {
              if (command._tag !== "StandardCommand") {
                return yield* Effect.die("Expected StandardCommand");
              }
              const env = (command.options.env ?? {}) as Record<string, string | undefined>;
              observedHome = env.HOME;
              observedUserProfile = env.USERPROFILE;
              observedForceFile = env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE;
              if (observedHome) {
                copiedTokenExisted = yield* fs.exists(
                  path.join(observedHome, ".gemini", "antigravity-cli", "antigravity-oauth-token"),
                );
              }
              return makeMockHandle({ stdout: SAMPLE_USAGE_STDOUT });
            }),
          );
          const usage = yield* makeConstructAntigravityUsageProbe({
            authMethod: "oauth-personal",
            profileDirectory,
            baseEnv: { HOME: "/home/default", USERPROFILE: "C:\\Users\\default" },
            resolveExecutable: Effect.succeed({
              executablePath: "/opt/agy",
              source: "managed",
              version: "1.5.21",
              managedVersionDirectory: null,
            }),
          }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
          const result = yield* usage.probe;
          expect(result.unavailable).toBeUndefined();
          expect(observedHome).toBeDefined();
          expect(observedHome).not.toBe("/home/default");
          expect(observedUserProfile).toBe(observedHome);
          expect(observedForceFile).toBe("1");
          expect(copiedTokenExisted).toBe(true);
          // Temp home is cleaned up once the probe finishes.
          expect(yield* fs.exists(observedHome!)).toBe(false);
        }),
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            Layer.succeed(HostProcess.Platform, "win32"),
          ),
        ),
      ),
  );

  it.effect("kills child and holds off polling when agy asks for interactive sign-in", () =>
    Effect.gen(function* () {
      let spawns = 0;
      let killed = false;
      const spawner = ChildProcessSpawner.make(() => {
        spawns++;
        return Effect.succeed(
          makeMockHandle({
            stderr:
              "Authentication required. Please visit the URL to log in:\nhttps://accounts.google.com/...",
            onKill: () => {
              killed = true;
            },
          }),
        );
      });
      const usage = yield* makeConstructAntigravityUsageProbe({
        authMethod: "oauth-personal",
        baseEnv: {},
        resolveExecutable: Effect.succeed({
          executablePath: "/opt/agy",
          source: "managed",
          version: "1.5.21",
          managedVersionDirectory: null,
        }),
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Layer.succeed(HostProcess.Platform, "win32"),
          ),
        ),
      );
      const first = yield* usage.probe;
      expect(killed).toBe(true);
      expect(first.unavailable?.reason).toBe("probeFailed");
      expect(spawns).toBe(1);

      // Hold suppresses further spawns until clear().
      const second = yield* usage.probe;
      expect(second.unavailable?.reason).toBe("probeFailed");
      expect(spawns).toBe(1);

      yield* usage.clear;
      yield* usage.probe;
      expect(spawns).toBe(2);
    }),
  );

  it.effect("latches off permanently for a binary that executes /usage as a model turn", () =>
    Effect.gen(function* () {
      let spawns = 0;
      const spawner = ChildProcessSpawner.make(() => {
        spawns++;
        return Effect.succeed(
          makeMockHandle({
            stdout: JSON.stringify({
              status: "SUCCESS",
              conversation_id: "billed-conv-1",
              num_turns: 1,
              response: "Here is your usage...",
            }),
          }),
        );
      });
      const usage = yield* makeConstructAntigravityUsageProbe({
        authMethod: "oauth-personal",
        baseEnv: {},
        resolveExecutable: Effect.succeed({
          executablePath: "/opt/agy",
          source: "managed",
          version: "1.5.21",
          managedVersionDirectory: null,
        }),
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Layer.succeed(HostProcess.Platform, "linux"),
          ),
        ),
      );
      const first = yield* usage.probe;
      expect(first.unavailable?.reason).toBe("unsupported");
      expect(spawns).toBe(1);

      // Even after clear(), the same binary remains latched off.
      yield* usage.clear;
      const second = yield* usage.probe;
      expect(second.unavailable?.reason).toBe("unsupported");
      expect(spawns).toBe(1);
    }),
  );

  it.effect("retries transient --version failures instead of caching unsupported forever", () =>
    Effect.gen(function* () {
      let versionCalls = 0;
      const spawner = ChildProcessSpawner.make((command) => {
        if (command._tag !== "StandardCommand") return Effect.die("Expected StandardCommand");
        if (command.args[0] === "--version") {
          versionCalls++;
          return versionCalls === 1
            ? Effect.succeed(makeMockHandle({ exitCode: 1, stderr: "transient error" }))
            : Effect.succeed(makeMockHandle({ exitCode: 0, stdout: "agy v1.5.21\n" }));
        }
        return Effect.succeed(makeMockHandle({ stdout: SAMPLE_USAGE_STDOUT }));
      });
      const usage = yield* makeConstructAntigravityUsageProbe({
        authMethod: "oauth-personal",
        baseEnv: {},
        resolveExecutable: Effect.succeed({
          executablePath: "/usr/local/bin/agy",
          source: "path",
          version: null,
          managedVersionDirectory: null,
        }),
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Layer.succeed(HostProcess.Platform, "linux"),
          ),
        ),
      );
      const first = yield* usage.probe;
      expect(first.unavailable?.reason).toBe("probeFailed");
      expect(versionCalls).toBe(1);

      const second = yield* usage.probe;
      expect(second.unavailable).toBeUndefined();
      expect(second.windows).toHaveLength(4);
      expect(versionCalls).toBe(2);
    }),
  );

  it.effect("uses `agy usage --json` on agy 1.5.22+ and handles clean signed-out errors", () =>
    Effect.gen(function* () {
      const seenArgs: Array<ReadonlyArray<string>> = [];
      let signedOut = false;
      const spawner = ChildProcessSpawner.make((command) => {
        if (command._tag !== "StandardCommand") return Effect.die("Expected StandardCommand");
        seenArgs.push(command.args.map(String));
        if (command.args[0] === "--version") {
          return Effect.succeed(makeMockHandle({ exitCode: 0, stdout: "1.5.22\n" }));
        }
        return signedOut
          ? Effect.succeed(
              makeMockHandle({
                exitCode: 1,
                stderr:
                  "Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.\n",
              }),
            )
          : Effect.succeed(makeMockHandle({ stdout: SAMPLE_USAGE_STDOUT }));
      });
      const usage = yield* makeConstructAntigravityUsageProbe({
        authMethod: "oauth-personal",
        baseEnv: {},
        resolveExecutable: Effect.succeed({
          executablePath: "/usr/local/bin/agy",
          source: "path",
          version: null,
          managedVersionDirectory: null,
        }),
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Layer.succeed(HostProcess.Platform, "linux"),
          ),
        ),
      );
      const first = yield* usage.probe;
      expect(first.unavailable).toBeUndefined();
      expect(first.windows).toHaveLength(4);
      expect(seenArgs).toEqual([["--version"], ["usage", "--json"]]);

      signedOut = true;
      yield* usage.clear;
      const second = yield* usage.probe;
      expect(second.unavailable?.reason).toBe("probeFailed");
      expect(seenArgs).toEqual([["--version"], ["usage", "--json"], ["--version"], ["usage", "--json"]]);

      // Signed-out hold prevents repeated spawns until clear().
      const third = yield* usage.probe;
      expect(third.unavailable?.reason).toBe("probeFailed");
      expect(seenArgs).toHaveLength(4);
    }),
  );

  it.effect(
    "derives a stable credentialFingerprint from id_token_email so matching accounts merge across environments",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ag-fp-" });
          const writeProfileToken = (name: string, email: string) =>
            Effect.gen(function* () {
              const profileDir = path.join(root, name);
              const acpDir = path.join(profileDir, "antigravity-acp");
              yield* fs.makeDirectory(acpDir, { recursive: true });
              yield* fs.writeFileString(
                path.join(acpDir, "antigravity-oauth-token"),
                JSON.stringify({ id_token_email: email, auth_method: "consumer" }),
              );
              return profileDir;
            });

          const profileA = yield* writeProfileToken("env-a", "User@Example.com");
          const profileB = yield* writeProfileToken("env-b", " user@example.com ");
          const profileC = yield* writeProfileToken("env-c", "other@example.com");

          const spawner = ChildProcessSpawner.make(() =>
            Effect.succeed(makeMockHandle({ stdout: SAMPLE_USAGE_STDOUT })),
          );
          const readFor = (profileDirectory: string) =>
            makeConstructAntigravityUsageProbe({
              authMethod: "oauth-personal",
              profileDirectory,
              baseEnv: {},
              resolveExecutable: Effect.succeed({
                executablePath: "/usr/local/bin/agy",
                source: "managed",
                version: "1.5.22",
                managedVersionDirectory: null,
              }),
            }).pipe(
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
              Effect.flatMap((p) => p.probe),
            );

          const [limitsA, limitsB, limitsC] = yield* Effect.all([
            readFor(profileA),
            readFor(profileB),
            readFor(profileC),
          ]);
          expect(limitsA.credentialFingerprint).toMatch(/^[0-9a-f]{64}$/);
          expect(limitsB.credentialFingerprint).toBe(limitsA.credentialFingerprint);
          expect(limitsC.credentialFingerprint).not.toBe(limitsA.credentialFingerprint);
          expect(JSON.stringify(limitsA)).not.toMatch(/user@example\.com/i);

          const makeProvider = (limits: ServerProviderUsageLimits): ServerProvider => ({
            instanceId: ProviderInstanceId.make("antigravity"),
            driver: ProviderDriverKind.make("antigravity"),
            displayName: "Antigravity",
            showInteractionModeToggle: false,
            supportedRuntimeModes: ["full-access"],
            enabled: true,
            installed: true,
            version: "1.5.22",
            status: "ready",
            auth: { status: "authenticated", type: "oauth-personal", label: "Google account" },
            checkedAt: limits.checkedAt,
            models: [],
            slashCommands: [],
            skills: [],
            usageLimits: limits,
          });
          const presentations = new Map([
            [
              EnvironmentId.make("env-a"),
              {
                entry: { target: { label: "Env A" } },
                serverConfig: { providers: [makeProvider(limitsA)], usageLimitSources: [] },
              },
            ],
            [
              EnvironmentId.make("env-b"),
              {
                entry: { target: { label: "Env B" } },
                serverConfig: { providers: [makeProvider(limitsB)], usageLimitSources: [] },
              },
            ],
            [
              EnvironmentId.make("env-c"),
              {
                entry: { target: { label: "Env C" } },
                serverConfig: { providers: [makeProvider(limitsC)], usageLimitSources: [] },
              },
            ],
          ]);
          const accounts = collectLimitAccounts(presentations);
          expect(accounts).toHaveLength(2);
          const merged = accounts.find((account) => account.environments.length === 2);
          expect(merged?.environments.map((env) => env.label)).toEqual(["Env A", "Env B"]);
        }),
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            Layer.succeed(HostProcess.Platform, "linux"),
          ),
        ),
      ),
  );
});

describe("makeConstructAntigravityUsageTracker", () => {
  it.effect("publishes probed limits and clears them on sign-in", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const limits: ServerProviderUsageLimits = {
          checkedAt: "2026-12-02T19:00:00.000Z",
          windows: [
            { id: "gemini-5h", kind: "session", label: "Gemini · 5-hour", usedPercent: 25 },
          ],
        };
        const metadata = yield* SubscriptionRef.make<{
          readonly authRevision: number;
          readonly draft: ServerProviderDraft;
        }>({
          authRevision: 1,
          draft: {
            displayName: "Antigravity",
            showInteractionModeToggle: false,
            supportedRuntimeModes: ["full-access"],
            enabled: true,
            installed: true,
            version: "1.5.21",
            status: "ready",
            auth: { status: "authenticated" },
            checkedAt: "2026-12-02T19:00:00.000Z",
            models: [],
            slashCommands: [],
            skills: [],
          },
        });
        let clears = 0;
        const republished = yield* Deferred.make<void>();
        const tracker = yield* makeConstructAntigravityUsageTracker({
          metadata,
          options: {
            probe: Effect.succeed(limits),
            clear: Effect.sync(() => {
              clears++;
            }),
          },
        });
        yield* tracker.bindRepublish(
          Deferred.succeed(republished, undefined).pipe(Effect.as({} as ServerProvider)),
        );
        yield* tracker.refresh(1);
        yield* Deferred.await(republished);
        expect((yield* SubscriptionRef.get(metadata)).draft.usageLimits).toEqual(limits);

        yield* tracker.onSignedIn;
        expect(clears).toBe(1);
        expect((yield* SubscriptionRef.get(metadata)).draft.usageLimits).toBeUndefined();
      }),
    ),
  );
});
