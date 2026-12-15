import type { createPeerLinkEnvironmentAtoms } from "@t3tools/client-runtime/state/peerLinks";
import * as Effect from "effect/Effect";

import { connectionAtomRuntime } from "../connection/runtime";
import {
  type ConstructPeerCaDeps,
  createConstructPeerCaCommands,
  withConstructPeerCa as withConstructPeerCaLogic,
} from "./constructPeerCa.logic";
import { environmentPresentations } from "./presentation";

const { readLocalCa: readLocalCaCommand, trustPeerCa: trustPeerCaCommand } =
  createConstructPeerCaCommands(connectionAtomRuntime);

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
    readLocalCaCommand.run(registry, { environmentId, input: {} }).pipe(
      Effect.map((result) => result.certificate),
      Effect.tapError((error) =>
        Effect.sync(() => {
          console.warn("[construct-peer-ca] construct.peerCa.local failed", error);
        }),
      ),
      Effect.orElseSucceed(() => null),
    ),
  trustPeerCa: (registry, environmentId, certificates) =>
    trustPeerCaCommand
      .run(registry, { environmentId, input: { certificates: [...certificates] } })
      .pipe(
        Effect.tapError((error) =>
          Effect.sync(() => {
            console.warn("[construct-peer-ca] construct.peerCa.trust failed", error);
          }),
        ),
        Effect.asVoid,
        Effect.ignore,
      ),
};

export function withConstructPeerCa<R, E>(
  base: ReturnType<typeof createPeerLinkEnvironmentAtoms<R, E>>,
): ReturnType<typeof createPeerLinkEnvironmentAtoms<R, E>> {
  return withConstructPeerCaLogic(base, defaultDeps);
}
