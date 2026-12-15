import { type EnvironmentId, WS_METHODS } from "@t3tools/contracts";
import { request, requestGuarded } from "@t3tools/client-runtime/rpc";
import { createRuntimeCommand, runInEnvironment } from "@t3tools/client-runtime/state/runtime";
import type { createPeerLinkEnvironmentAtoms } from "@t3tools/client-runtime/state/peerLinks";
import * as Effect from "effect/Effect";

import { connectionAtomRuntime } from "../connection/runtime";
import {
  type ConstructPeerCaDeps,
  withConstructPeerCa as withConstructPeerCaLogic,
} from "./constructPeerCa.logic";
import { environmentPresentations } from "./presentation";

const readLocalCaCommand = createRuntimeCommand(connectionAtomRuntime, {
  label: "construct-peer-ca:local",
  execute: (target: { readonly environmentId: EnvironmentId }) =>
    runInEnvironment(target.environmentId, request(WS_METHODS.constructReadLocalCa, {})),
});

const trustPeerCaCommand = createRuntimeCommand(connectionAtomRuntime, {
  label: "construct-peer-ca:trust",
  execute: (target: {
    readonly environmentId: EnvironmentId;
    readonly certificates: ReadonlyArray<string>;
  }) =>
    runInEnvironment(
      target.environmentId,
      requestGuarded(WS_METHODS.constructTrustPeerCa, { certificates: [...target.certificates] }),
    ),
});

const defaultDeps: ConstructPeerCaDeps = {
  supportsPeerCa: (registry, environmentId) =>
    registry
      .get(environmentPresentations.serverConfigsAtom)
      .get(environmentId)
      ?.environment.capabilities.constructPeerCa === true,
  resolveDesktopPeerCa: (urls) => {
    const fn =
      typeof window === "undefined" ? undefined : window.desktopBridge?.constructResolvePeerCa;
    return typeof fn === "function" ? fn(urls) : null;
  },
  readLocalCa: (registry, environmentId) =>
    readLocalCaCommand.run(registry, { environmentId }).pipe(
      Effect.map((result) => result.certificate),
      Effect.orElseSucceed(() => null),
    ),
  trustPeerCa: (registry, environmentId, certificates) =>
    trustPeerCaCommand.run(registry, { environmentId, certificates }).pipe(Effect.ignore),
};

export function withConstructPeerCa<R, E>(
  base: ReturnType<typeof createPeerLinkEnvironmentAtoms<R, E>>,
): ReturnType<typeof createPeerLinkEnvironmentAtoms<R, E>> {
  return withConstructPeerCaLogic(base, defaultDeps);
}
