import type { ConstructPeerCaResolveResult } from "@t3tools/contracts/constructPeerCa";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { EnvironmentRegistry } from "@t3tools/client-runtime/connection";
import type { createPeerLinkEnvironmentAtoms } from "@t3tools/client-runtime/state/peerLinks";
import { createEnvironmentRpcCommand } from "@t3tools/client-runtime/state/runtime";
import * as Effect from "effect/Effect";
import type { Atom, AtomRegistry } from "effect/reactivity";

// Guarded RPCs (like `construct.peerCa.trust`, which requires `access:write`) MUST go through
// `createEnvironmentRpcCommand` so `RpcPermissionGuard` is provided against the live session;
// calling `requestGuarded` inside `createRuntimeCommand` hits the default-deny guard.
export function createConstructPeerCaCommands<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, E>,
) {
  return {
    readLocalCa: createEnvironmentRpcCommand(runtime, {
      label: "construct-peer-ca:local",
      tag: WS_METHODS.constructReadLocalCa,
    }),
    trustPeerCa: createEnvironmentRpcCommand(runtime, {
      label: "construct-peer-ca:trust",
      tag: WS_METHODS.constructTrustPeerCa,
    }),
  };
}

/** Unique `https:` origins in `urls`, preserving order. */
export function httpsPeerUrls(urls: ReadonlyArray<string>): ReadonlyArray<string> {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of urls) {
    try {
      const parsed = new URL(raw.trim());
      if (parsed.protocol !== "https:") continue;
      if (seen.has(parsed.origin)) continue;
      seen.add(parsed.origin);
      out.push(parsed.origin);
    } catch {
      // Ignore invalid URLs; the server reports them on peerLinks.link.
    }
  }
  return out;
}

export interface ConstructPeerCaDeps {
  readonly supportsPeerCa: (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
  ) => boolean;
  readonly resolveDesktopPeerCa: (
    urls: ReadonlyArray<string>,
  ) => Promise<ConstructPeerCaResolveResult> | null;
  readonly readLocalCa: (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
  ) => Effect.Effect<string | null>;
  readonly trustPeerCa: (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    certificates: ReadonlyArray<string>,
  ) => Effect.Effect<void>;
}

/**
 * Ensures the linking environment (`sourceEnvironmentId`) trusts any custom root CA certificate
 * for `urls` before `peerLinks.link` / `peerLinks.answerRequest` dials the target.
 *
 * 1. In the patched Desktop app, probes `urls` against this PC's trusted CAs (OS root store +
 *    Construct's saved VM CA files). If verified against a public CA, does nothing. If verified
 *    against a custom root CA, sends that root CA to `sourceEnvironmentId`.
 * 2. When unresolved (e.g. a browser client, or a route unreachable directly from the Desktop
 *    process) and `targetEnvironmentId` is a connected Construct-patched environment, falls back
 *    to reading the target VM's `/etc/construct/t3code-ca.crt`.
 *
 * Best-effort: failures never prevent the underlying peer link call from running and reporting
 * its own error.
 */
export function ensurePeerCaTrusted(
  registry: AtomRegistry.AtomRegistry,
  input: {
    readonly sourceEnvironmentId: EnvironmentId;
    readonly urls: ReadonlyArray<string>;
    readonly targetEnvironmentId?: EnvironmentId | undefined;
  },
  deps: ConstructPeerCaDeps,
): Effect.Effect<void> {
  return Effect.gen(function* () {
    if (!deps.supportsPeerCa(registry, input.sourceEnvironmentId)) return;
    const urls = httpsPeerUrls(input.urls);
    if (urls.length === 0) return;

    let certificates: ReadonlyArray<string> = [];
    const desktopPromise = deps.resolveDesktopPeerCa(urls);
    if (desktopPromise !== null) {
      const resolved = yield* Effect.tryPromise(() => desktopPromise).pipe(
        Effect.tapError((error) =>
          Effect.sync(() => {
            console.warn("[construct-peer-ca] desktopBridge.constructResolvePeerCa failed", error);
          }),
        ),
        Effect.orElseSucceed(
          (): ConstructPeerCaResolveResult => ({ status: "unresolved", certificates: [] }),
        ),
      );
      if (resolved.status === "public") return;
      if (resolved.status === "trusted" && resolved.certificates.length > 0) {
        certificates = resolved.certificates;
      }
    }

    if (
      certificates.length === 0 &&
      input.targetEnvironmentId !== undefined &&
      deps.supportsPeerCa(registry, input.targetEnvironmentId)
    ) {
      const localCa = yield* deps.readLocalCa(registry, input.targetEnvironmentId).pipe(
        Effect.orElseSucceed(() => null),
      );
      if (localCa !== null) certificates = [localCa];
    }

    if (certificates.length > 0) {
      yield* deps.trustPeerCa(registry, input.sourceEnvironmentId, certificates).pipe(
        Effect.ignore,
      );
    }
  });
}

/**
 * Wraps the peer-link commands (`link`, `linkInBatch`, `answerRequest`) so every linking flow
 * — EnvironmentsMap drag-and-drop, Link dialog, Link several, Also link back, Handoff, and
 * LinkRequestCard — automatically trusts custom root CAs before the server connects.
 */
export function withConstructPeerCa<R, E>(
  base: ReturnType<typeof createPeerLinkEnvironmentAtoms<R, E>>,
  deps: ConstructPeerCaDeps,
): ReturnType<typeof createPeerLinkEnvironmentAtoms<R, E>> {
  return {
    ...base,
    link: {
      ...base.link,
      run: (registry, value) =>
        ensurePeerCaTrusted(
          registry,
          {
            sourceEnvironmentId: value.environmentId,
            urls: [value.input.url, ...(value.input.alternateUrls ?? [])],
            targetEnvironmentId: value.input.expectedEnvironmentId,
          },
          deps,
        ).pipe(Effect.andThen(base.link.run(registry, value))),
    },
    linkInBatch: {
      ...base.linkInBatch,
      run: (registry, value) =>
        ensurePeerCaTrusted(
          registry,
          {
            sourceEnvironmentId: value.environmentId,
            urls: [value.input.url, ...(value.input.alternateUrls ?? [])],
            targetEnvironmentId: value.input.expectedEnvironmentId,
          },
          deps,
        ).pipe(Effect.andThen(base.linkInBatch.run(registry, value))),
    },
    answerRequest: {
      ...base.answerRequest,
      run: (registry, value) => {
        if (value.input.answer.type !== "link") return base.answerRequest.run(registry, value);
        const answer = value.input.answer;
        return ensurePeerCaTrusted(
          registry,
          {
            sourceEnvironmentId: value.environmentId,
            urls: answer.urls,
            targetEnvironmentId: answer.environmentId,
          },
          deps,
        ).pipe(Effect.andThen(base.answerRequest.run(registry, value)));
      },
    },
  };
}
