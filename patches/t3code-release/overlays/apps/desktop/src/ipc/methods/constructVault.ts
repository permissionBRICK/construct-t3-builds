import {
  ConstructVaultApprovalsResult,
  ConstructVaultDecideResult,
  ConstructVaultEntryInput,
} from "@t3tools/contracts/constructVaultPending";
import * as Electron from "electron";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as ConstructAgent from "../../construct/ConstructAgent.ts";
import * as ConstructVaultApprovals from "../../construct/ConstructVaultApprovals.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

let lastApprovalsBackend: "agent" | "companion" | null = null;

function isSenderWindowForeground(event: DesktopIpc.DesktopIpcInvokeEvent | undefined): boolean {
  if (event === undefined) return false;
  const sender = Electron.webContents.fromId(event.sender.id);
  if (!sender || sender.isDestroyed()) return false;
  const win = Electron.BrowserWindow.fromWebContents(sender);
  return win !== null && !win.isDestroyed() && win.isVisible() && !win.isMinimized() && win.isFocused();
}

const optionalEnv = (name: string) =>
  Config.String(name).pipe(
    Config.option,
    Effect.orElseSucceed(() => Option.none<string>()),
    Effect.map(Option.getOrUndefined),
  );

const companionOptions = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  return {
    platform: environment.platform,
    localAppData: yield* optionalEnv("LOCALAPPDATA"),
    temp: yield* optionalEnv("TEMP"),
  } satisfies ConstructVaultApprovals.ConstructVaultCompanionOptions;
});

/** The device agent on this PC (the new Construct), or null: then the Companion answers. */
const findAgent = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const env = {
    CONSTRUCT_AGENT_HOME: yield* optionalEnv("CONSTRUCT_AGENT_HOME"),
    LOCALAPPDATA: yield* optionalEnv("LOCALAPPDATA"),
    XDG_DATA_HOME: yield* optionalEnv("XDG_DATA_HOME"),
  };
  return yield* Effect.promise(() =>
    ConstructAgent.findConstructAgent({
      platform: environment.platform,
      homeDirectory: environment.homeDirectory,
      env,
    }),
  );
});

/** The key vault approvals the device agent's engines, or the Construct Companion on this
 *  PC, wait on. */
export const constructVaultApprovals = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.CONSTRUCT_VAULT_APPROVALS_CHANNEL,
  payload: Schema.Void,
  result: ConstructVaultApprovalsResult,
  handler: Effect.fn("desktop.ipc.constructVault.approvals")(function* () {
    const agent = yield* findAgent;
    if (agent !== null) {
      const approvals = yield* Effect.promise(() => ConstructAgent.listConstructAgentApprovals(agent));
      lastApprovalsBackend = approvals === null ? null : "agent";
      return approvals === null ? { available: false as const } : { available: true as const, approvals };
    }
    const options = yield* companionOptions;
    const result = yield* Effect.promise(() =>
      ConstructVaultApprovals.listConstructVaultApprovals(options),
    );
    lastApprovalsBackend = result.available ? "companion" : null;
    return result;
  }),
});

/** Approve or deny one of them, or save an entry request's value; the id and decision are
 *  validated in the main process. */
export const constructVaultDecide = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.CONSTRUCT_VAULT_DECIDE_CHANNEL,
  payload: Schema.Struct({
    id: Schema.String,
    decision: Schema.String,
    entry: Schema.optionalKey(ConstructVaultEntryInput),
  }),
  result: ConstructVaultDecideResult,
  handler: Effect.fn("desktop.ipc.constructVault.decide")(function* (input) {
    const agent = ConstructAgent.parseConstructAgentApprovalId(input.id) === null ? null : yield* findAgent;
    if (agent !== null) {
      return yield* Effect.promise(() =>
        ConstructAgent.decideConstructAgentApproval(agent, input.id, input.decision, input.entry),
      );
    }
    const options = yield* companionOptions;
    return yield* Effect.promise(() =>
      ConstructVaultApprovals.decideConstructVaultApproval(input.id, input.decision, options),
    );
  }),
});

/** Which approvals the banner shows inline (the device agent's, or the Construct
 *  Companion's); the ids are checked before sending, and nothing about the report comes
 *  back (the tray's own pop-out covers failures). */
export const constructVaultDisplayed = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.CONSTRUCT_VAULT_DISPLAYED_CHANNEL,
  payload: Schema.Struct({ ids: Schema.Array(Schema.String) }),
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.constructVault.displayed")(function* (input, event) {
    if (!isSenderWindowForeground(event)) return;
    const backend = lastApprovalsBackend;
    if (backend === null) return;
    if (backend === "agent") {
      const agent = yield* findAgent;
      if (agent === null || !isSenderWindowForeground(event)) return;
      yield* Effect.promise(() =>
        ConstructAgent.reportConstructAgentDisplayed(agent, input.ids),
      );
      return;
    }
    const options = yield* companionOptions;
    if (!isSenderWindowForeground(event)) return;
    yield* Effect.promise(() =>
      ConstructVaultApprovals.reportConstructVaultDisplayed(input.ids, options),
    );
  }),
});
