import {
  AuthAccessReadScope,
  AuthAccessWriteScope,
  type AuthSessionState,
} from "@t3tools/contracts/auth";
import { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import {
  AVAILABLE_CONNECTION_STATE,
  BearerConnectionTarget,
  EnvironmentRegistry,
  EnvironmentSupervisor,
  type PreparedConnection,
} from "@t3tools/client-runtime/connection";
import type { RpcSession } from "@t3tools/client-runtime/rpc";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  type ConstructPeerCaDeps,
  createConstructPeerCaCommands,
  ensurePeerCaTrusted,
  httpsPeerUrls,
  withConstructPeerCa,
} from "./constructPeerCa.logic";

const VM_A = EnvironmentId.make("vm-a");
const VM_B = EnvironmentId.make("vm-b");
const FAKE_REGISTRY = {} as AtomRegistry.AtomRegistry;
const FAKE_CA = "-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----\n";

describe("constructPeerCa.logic", () => {
  it("filters and deduplicates HTTPS origins", () => {
    expect(
      httpsPeerUrls([
        "http://vm-b.mshome.net:5177",
        "https://vm-b.host2.example:2310/path",
        "https://vm-b.host2.example:2310/other",
        "https://vm-b.alt.example",
        "not a url",
      ]),
    ).toEqual(["https://vm-b.host2.example:2310", "https://vm-b.alt.example"]);
  });

  it("pushes Desktop-resolved custom root CA to the source environment before linking", async () => {
    const order: string[] = [];
    const deps: ConstructPeerCaDeps = {
      supportsPeerCa: () => true,
      resolveDesktopPeerCa: vi.fn(async () => {
        order.push("resolve");
        return { status: "trusted" as const, certificates: [FAKE_CA] };
      }),
      readLocalCa: vi.fn(() => Effect.succeed(null)),
      trustPeerCa: vi.fn((_reg, envId, certs) =>
        Effect.sync(() => {
          order.push(`trust:${envId}:${certs.length}`);
        }),
      ),
    };

    const base = {
      link: {
        label: "link",
        run: vi.fn(() =>
          Effect.sync(() => {
            order.push("link");
            return "linked";
          }),
        ),
      },
      linkInBatch: {
        label: "linkInBatch",
        run: vi.fn(() => Effect.succeed("batch-linked")),
      },
      answerRequest: {
        label: "answerRequest",
        run: vi.fn(() => Effect.succeed(undefined)),
      },
    } as unknown as Parameters<typeof withConstructPeerCa>[0];

    const wrapped = withConstructPeerCa(base, deps);
    const result = await Effect.runPromise(
      wrapped.link.run(FAKE_REGISTRY, {
        environmentId: VM_A,
        input: {
          url: "https://vm-b.host2.example:2310",
          pairingCode: "code-123",
          access: "full-access",
          expectedEnvironmentId: VM_B,
        },
      }),
    );

    expect(result).toBe("linked");
    expect(order).toEqual(["resolve", `trust:${VM_A}:1`, "link"]);
    expect(deps.readLocalCa).not.toHaveBeenCalled();
  });

  it("does not trust any CA when Desktop verifies the target against public CAs", async () => {
    const deps: ConstructPeerCaDeps = {
      supportsPeerCa: () => true,
      resolveDesktopPeerCa: vi.fn(async () => ({ status: "public" as const, certificates: [] })),
      readLocalCa: vi.fn(() => Effect.succeed(FAKE_CA)),
      trustPeerCa: vi.fn(() => Effect.void),
    };

    await Effect.runPromise(
      ensurePeerCaTrusted(
        FAKE_REGISTRY,
        {
          sourceEnvironmentId: VM_A,
          urls: ["https://vm-b.example"],
          targetEnvironmentId: VM_B,
        },
        deps,
      ),
    );

    expect(deps.readLocalCa).not.toHaveBeenCalled();
    expect(deps.trustPeerCa).not.toHaveBeenCalled();
  });

  it("falls back to reading target VM local CA when Desktop resolution is unresolved or absent", async () => {
    const deps: ConstructPeerCaDeps = {
      supportsPeerCa: () => true,
      resolveDesktopPeerCa: () => null,
      readLocalCa: vi.fn(() => Effect.succeed(FAKE_CA)),
      trustPeerCa: vi.fn(() => Effect.void),
    };

    await Effect.runPromise(
      ensurePeerCaTrusted(
        FAKE_REGISTRY,
        {
          sourceEnvironmentId: VM_A,
          urls: ["https://vm-b.host2.example:2310"],
          targetEnvironmentId: VM_B,
        },
        deps,
      ),
    );

    expect(deps.readLocalCa).toHaveBeenCalledWith(FAKE_REGISTRY, VM_B);
    expect(deps.trustPeerCa).toHaveBeenCalledWith(FAKE_REGISTRY, VM_A, [FAKE_CA]);
  });

  it("skips CA resolution when source server does not advertise constructPeerCa", async () => {
    const deps: ConstructPeerCaDeps = {
      supportsPeerCa: (_reg, envId) => envId !== VM_A,
      resolveDesktopPeerCa: vi.fn(async () => ({ status: "trusted" as const, certificates: [FAKE_CA] })),
      readLocalCa: vi.fn(() => Effect.succeed(FAKE_CA)),
      trustPeerCa: vi.fn(() => Effect.void),
    };

    await Effect.runPromise(
      ensurePeerCaTrusted(
        FAKE_REGISTRY,
        {
          sourceEnvironmentId: VM_A,
          urls: ["https://vm-b.host2.example:2310"],
          targetEnvironmentId: VM_B,
        },
        deps,
      ),
    );

    expect(deps.resolveDesktopPeerCa).not.toHaveBeenCalled();
    expect(deps.readLocalCa).not.toHaveBeenCalled();
    expect(deps.trustPeerCa).not.toHaveBeenCalled();
  });

  it("wraps answerRequest only for link answers and never blocks on desktop errors", async () => {
    const deps: ConstructPeerCaDeps = {
      supportsPeerCa: () => true,
      resolveDesktopPeerCa: vi.fn(() => Promise.reject(new Error("ipc boom"))),
      readLocalCa: vi.fn(() => Effect.succeed(null)),
      trustPeerCa: vi.fn(() => Effect.void),
    };
    const baseAnswer = vi.fn(() => Effect.succeed(undefined));
    const base = {
      link: { label: "link", run: vi.fn(() => Effect.void) },
      linkInBatch: { label: "linkInBatch", run: vi.fn(() => Effect.void) },
      answerRequest: { label: "answerRequest", run: baseAnswer },
    } as unknown as Parameters<typeof withConstructPeerCa>[0];

    const wrapped = withConstructPeerCa(base, deps);

    // Decline should skip CA resolution entirely.
    await Effect.runPromise(
      wrapped.answerRequest.run(FAKE_REGISTRY, {
        environmentId: VM_A,
        input: {
          threadId: ThreadId.make("t1"),
          turnItemId: TurnItemId.make("i1"),
          answer: { type: "decline" },
        },
      }),
    );
    expect(deps.resolveDesktopPeerCa).not.toHaveBeenCalled();
    expect(baseAnswer).toHaveBeenCalledTimes(1);

    // Link answer should still run even when Desktop IPC rejects.
    await Effect.runPromise(
      wrapped.answerRequest.run(FAKE_REGISTRY, {
        environmentId: VM_A,
        input: {
          threadId: ThreadId.make("t1"),
          turnItemId: TurnItemId.make("i2"),
          answer: {
            type: "link",
            environmentId: VM_B,
            urls: ["https://vm-b.host2.example:2310"],
            access: "full-access",
            pairingCode: "code-456",
          },
        },
      }),
    );
    expect(deps.resolveDesktopPeerCa).toHaveBeenCalledTimes(1);
    expect(baseAnswer).toHaveBeenCalledTimes(2);
  });

  it("authorizes construct.peerCa.trust via RpcPermissionGuard when access:write is granted and blocks when absent", async () => {
    const makeSessionState = (writable: boolean): AuthSessionState => ({
      authenticated: true,
      auth: {
        policy: "remote-reachable",
        bootstrapMethods: [],
        sessionMethods: [],
        sessionCookieName: "test",
      },
      scopes: [AuthAccessReadScope, ...(writable ? [AuthAccessWriteScope] : [])],
      permissions: [AuthAccessReadScope, ...(writable ? [AuthAccessWriteScope] : [])],
    });

    const runScenario = async (writable: boolean) => {
      const trustSpy = vi.fn(() => Effect.succeed({ added: 1, total: 1 }));
      const localSpy = vi.fn(() => Effect.succeed({ certificate: FAKE_CA }));
      const target = new BearerConnectionTarget({
        environmentId: VM_A,
        label: "VM A",
        connectionId: "vm-a-conn",
      });
      const prepared: PreparedConnection = {
        environmentId: VM_A,
        label: "VM A",
        httpBaseUrl: "https://vm-a.example:2300",
        socketUrl: "wss://vm-a.example:2300/ws",
        httpAuthorization: null,
        target,
      };
      const session = {
        client: {
          [WS_METHODS.constructTrustPeerCa]: trustSpy,
          [WS_METHODS.constructReadLocalCa]: localSpy,
        },
      } as unknown as RpcSession;
      const supervisor = {
        target,
        prepared: Effect.runSync(SubscriptionRef.make(Option.some(prepared))),
        session: Effect.runSync(SubscriptionRef.make(Option.some(session))),
        state: Effect.runSync(
          SubscriptionRef.make({
            ...AVAILABLE_CONNECTION_STATE,
            phase: "connected" as const,
          }),
        ),
      } as unknown as EnvironmentSupervisor.EnvironmentSupervisor["Service"];

      const testRuntime = Atom.runtime(
        Layer.mergeAll(
          Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, {
            run: (_id: EnvironmentId, effect: Effect.Effect<unknown>) =>
              Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
            followStream: (_id: EnvironmentId, stream: Stream.Stream<unknown>) =>
              Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]),
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make((request) =>
              Effect.succeed(
                HttpClientResponse.fromWeb(
                  request,
                  new Response(JSON.stringify(makeSessionState(writable)), {
                    status: 200,
                    headers: { "content-type": "application/json" },
                  }),
                ),
              ),
            ),
          ),
        ),
      );

      const registry = AtomRegistry.make();
      try {
        const commands = createConstructPeerCaCommands(testRuntime);
        const trustExit = await Effect.runPromiseExit(
          commands.trustPeerCa.run(registry, {
            environmentId: VM_A,
            input: { certificates: [FAKE_CA] },
          }),
        );
        const localResult = await Effect.runPromise(
          commands.readLocalCa.run(registry, {
            environmentId: VM_A,
            input: {},
          }),
        );
        return { trustExit, trustSpy, localResult, localSpy };
      } finally {
        registry.dispose();
      }
    };

    const denied = await runScenario(false);
    expect(denied.trustExit._tag).toBe("Failure");
    if (denied.trustExit._tag === "Failure") {
      expect(Cause.squash(denied.trustExit.cause)).toMatchObject({
        _tag: "EnvironmentAuthorizationError",
        requiredPermission: AuthAccessWriteScope,
      });
    }
    expect(denied.trustSpy).not.toHaveBeenCalled();
    expect(denied.localResult).toEqual({ certificate: FAKE_CA });
    expect(denied.localSpy).toHaveBeenCalledTimes(1);

    const allowed = await runScenario(true);
    expect(allowed.trustExit._tag).toBe("Success");
    if (allowed.trustExit._tag === "Success") {
      expect(allowed.trustExit.value).toEqual({ added: 1, total: 1 });
    }
    expect(allowed.trustSpy).toHaveBeenCalledWith({ certificates: [FAKE_CA] });
  });
});
