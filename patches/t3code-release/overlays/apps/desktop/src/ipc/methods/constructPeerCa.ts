import { ConstructPeerCaResolveResult } from "@t3tools/contracts/constructPeerCa";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as ConstructPeerCa from "../../construct/ConstructPeerCa.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

const optionalEnv = (name: string) =>
  Config.String(name).pipe(
    Config.option,
    Effect.orElseSucceed(() => Option.none<string>()),
    Effect.map(Option.getOrUndefined),
  );

/**
 * Resolves any non-public root CA certificate(s) this Desktop PC already trusts for the
 * peer HTTPS URL(s) being linked, so the linking environment can trust them automatically.
 */
export const constructResolvePeerCa = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.CONSTRUCT_RESOLVE_PEER_CA_CHANNEL,
  payload: Schema.Struct({ urls: Schema.Array(Schema.String) }),
  result: ConstructPeerCaResolveResult,
  handler: Effect.fn("desktop.ipc.constructPeerCa.resolve")(function* (input) {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const localAppData = yield* optionalEnv("LOCALAPPDATA");
    return yield* Effect.promise(() =>
      ConstructPeerCa.resolveConstructPeerCa(input.urls, {
        platform: environment.platform,
        localAppData,
      }),
    );
  }),
});
