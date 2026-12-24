import { useAtomValue } from "@effect/atom-react";
import type { ConstructInstanceInfo } from "@t3tools/contracts/ipc";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { AsyncResult } from "effect/reactivity";
import { ArrowUpCircleIcon, LoaderIcon, RefreshCwIcon, ServerCogIcon } from "lucide-react";
import { useCallback, useMemo, useState, useSyncExternalStore } from "react";

import { requestConfirmDialog } from "~/confirmDialog";
import { environmentCatalog } from "~/connection/catalog";
import { connectPairing as connectPairingAtom } from "~/connection/onboarding";
import { isElectron } from "../../env";
import { cn } from "../../lib/utils";
import { useDesktopUpdateState } from "../../state/desktopUpdate";
import { useEnvironments } from "../../state/environments";
import { useAtomCommand } from "../../state/use-atom-command";
import { startConstructUpdate } from "../constructUpdate";
import {
  isConstructRelinkRunning,
  relinkConstructCredential,
  subscribeConstructRelinkRunning,
} from "../ConstructAutoLink";
import { constructPairedRouteUrl, linkConstructInstance } from "../constructInstances.link";
import {
  constructConnectionAuthFailed,
  constructEnvironmentConnected, constructLinkedRemotes,
  getConstructRowAction,
  getConstructRowDetail,
  planConstructProviderRows,
  planConstructSettingsButton,
  type ConstructProviderRow,
} from "../constructInstances.logic";
import {
  withConstructReprovisionOffer,
  getConstructDisabledReason,
  getConstructUpdateActionLabel,
  getConstructUpdateDetail,
  getConstructUpdateHeadline,
  getConstructUpdateInfo,
  getConstructVersionLabel,
} from "../constructUpdate.logic";
import { Button } from "../ui/button";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { SettingsSection } from "./settingsLayout";

/**
 * Construct's entry on the Providers page of a Construct-built Desktop app. It is not a
 * chat provider — you cannot pick it as a harness — but like the Codex/Claude rows it
 * tracks an installed version (the Construct commit on this PC) against its upstream
 * (the GitHub ref) and against what the VM runs (the provisioned commit), plus the
 * upstream T3 Code release, and offers the one-click fix: update Construct here, or
 * reprovision the VM. It lives in its own section rather than inside an environment's
 * provider list because it describes this PC, and it matters most exactly when the VM
 * is offline or not yet connected — when the environment list is not rendered at all.
 * Renders nothing in browsers and stock builds.
 *
 * ONE ROW PER LINKED REMOTE (B14, plan §4.12 "T3 Desktop updater"): T3 links several
 * remotes at once, so under the host-wide Construct row there is one row per remote this
 * app is connected to. A remote that matches an instance in this PC's registry carries
 * THAT VM's provisioned commit, its own stale state and its own upstream T3 release, and
 * its Reprovision targets it by name; a remote that matches nothing is shown read-only,
 * saying so, rather than being hidden. `Update Construct` stays the single host-wide
 * action on the Construct row — Update-Construct.ps1 takes no target.
 */
export function ConstructProviderSection() {
  return isElectron ? <ConstructProviderSectionContent /> : null;
}

function ConstructProviderSectionContent() {
  // The remotes this app is LINKED to. `constructLinkedRemotes` decides which of the
  // app's environments are one, from T3's own statement of what each connection IS
  // (`entry.target._tag`) rather than from what its address looks like.
  const { environments } = useEnvironments();
  const remotes = useMemo(
    () =>
      constructLinkedRemotes(
        environments.map((environment) => ({
          environmentId: String(environment.environmentId),
          label: environment.label,
          displayUrl: environment.displayUrl,
          targetKind: environment.entry.target._tag,
          connected: constructEnvironmentConnected(environment),
        })),
      ),
    [environments],
  );
  // The same state and action as the update control in the sidebar.
  const state = withConstructReprovisionOffer(useDesktopUpdateState(), remotes);
  const info = getConstructUpdateInfo(state);
  const [isBusy, setIsBusy] = useState(false);
  const rows = useMemo(
    () =>
      planConstructProviderRows({
        remotes,
        info,
        t3LatestByChannel: info?.t3LatestByChannel ?? {},
        companionInstalled: info?.companionInstalled === true,
      }),
    [remotes, info],
  );

  const runAction = useCallback(async () => {
    const bridge = window.desktopBridge;
    if (!bridge || info === null || isBusy) return;
    setIsBusy(true);
    try {
      if (info.action !== null) {
        await startConstructUpdate(bridge, info);
        return;
      }
      const result = await bridge.checkForUpdate();
      if (!result.checked) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Could not check for Construct updates",
            description: result.state.message ?? "Construct-managed updates are disabled.",
          }),
        );
      }
    } catch (error) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "Could not check for Construct updates",
          description: error instanceof Error ? error.message : "Update check failed.",
        }),
      );
    } finally {
      setIsBusy(false);
    }
  }, [info, isBusy]);

  if (info === null) return null;

  const headline = getConstructUpdateHeadline(info);
  const disabledReason = getConstructDisabledReason(state);
  const detail =
    disabledReason === null
      ? getConstructUpdateDetail(info)
      : `${getConstructUpdateDetail(info)} ${disabledReason}`;
  const running = info.runningAction !== null;
  const checking = state?.status === "checking";
  const hasOffer = info.action !== null && !running;
  const needsAttention = info.error !== null && !hasOffer && !running;

  return (
    <SettingsSection title="Construct" id="construct-updates">
      <div className="mx-3 overflow-hidden rounded-lg border border-border/70 sm:mx-4">
        <div className="p-1">
          <div className="group flex min-h-19 items-start gap-3 rounded-md px-3 py-2 transition-colors hover:bg-foreground/4">
            <span className="mt-0.5 inline-flex size-4 shrink-0 items-center justify-center text-muted-foreground">
              <ServerCogIcon aria-hidden className="size-4" />
            </span>
            <span className="min-w-0 flex-1">
              <span className="flex min-w-0 items-center gap-2">
                <span className="truncate text-sm font-medium text-foreground">Construct</span>
                <code className="text-xs text-muted-foreground">
                  {getConstructVersionLabel(info)}
                </code>
                {hasOffer ? (
                  <span role="img" aria-label="Update available" className="inline-flex shrink-0">
                    <ArrowUpCircleIcon className="size-3.5 text-update-foreground" />
                  </span>
                ) : null}
              </span>
              <Tooltip>
                <TooltipTrigger
                  render={
                    <span className="mt-0.5 flex items-start gap-1.5 text-[13px] leading-[1.45] text-muted-foreground/80">
                      {needsAttention ? (
                        <span className="flex h-[1.45em] shrink-0 items-center">
                          <span className="size-1.5 shrink-0 rounded-full bg-warning" aria-hidden />
                        </span>
                      ) : null}
                      <span className="line-clamp-2 [overflow-wrap:anywhere]">
                        {headline}
                        {" · "}
                        {detail}
                      </span>
                    </span>
                  }
                />
                <TooltipPopup
                  side="bottom"
                  align="start"
                  className="max-w-[min(24rem,calc(100vw-2rem))]"
                >
                  <div className="grid gap-1 text-left">
                    <span className="text-sm font-medium">{headline}</span>
                    <span className="text-xs text-muted-foreground">{detail}</span>
                    <span className="text-xs text-muted-foreground">
                      {info.everything === undefined
                        ? `Construct ${info.repo}@${info.ref} · VM ${info.vmName} (${info.vmHost})`
                        : `Construct ${info.ref}`}{" "}
                      · T3 Code{" "}
                      {info.t3Version}
                      {info.t3LatestVersion !== null ? ` (upstream ${info.t3LatestVersion})` : ""}
                    </span>
                  </div>
                </TooltipPopup>
              </Tooltip>
            </span>
            <span className="flex h-5 shrink-0 items-center gap-2">
              <ConstructSettingsButton
                instanceName={null}
                state={planConstructSettingsButton(info.companionInstalled)}
              />
              <Button
                type="button"
                size="xs"
                variant={hasOffer ? "default" : "outline"}
                disabled={isBusy || running || checking || disabledReason !== null}
                title={disabledReason ?? undefined}
                onClick={() => void runAction()}
                aria-label={
                  hasOffer && info.action !== null
                    ? getConstructUpdateActionLabel(info.action)
                    : "Check for Construct updates"
                }
              >
                {running || checking ? (
                  <LoaderIcon className={cn("size-3", "animate-spin")} />
                ) : hasOffer ? null : (
                  <RefreshCwIcon className="size-3" />
                )}
                {running
                  ? "Running…"
                  : checking
                    ? "Checking…"
                    : hasOffer && info.action !== null
                      ? getConstructUpdateActionLabel(info.action)
                      : "Check"}
              </Button>
            </span>
          </div>
          {rows.map((row) => (
            <ConstructInstanceRow
              key={row.id}
              row={row}
              instance={info.instances.find((instance) => instance.name === row.instanceName) ?? null}
              disabledReason={disabledReason}
              running={running}
            />
          ))}
        </div>
      </div>
    </SettingsSection>
  );
}

/**
 * One linked remote, or one UNLINKED instance. A linked row says what its VM is missing;
 * the update itself is the one action of the Construct row and of the update control in
 * the sidebar, which covers every linked VM that is behind. A remote that matches nothing
 * is read-only and says why. An instance of the registry that runs T3 but that no
 * remote matches offers **Link** — the manual counterpart of the automatic link
 * (ConstructAutoLink.tsx), which also re-adds a connection the user removed by hand.
 */
function ConstructInstanceRow({
  row,
  instance,
  disabledReason,
  running,
}: {
  readonly row: ConstructProviderRow;
  readonly instance: ConstructInstanceInfo | null;
  readonly disabledReason: string | null;
  readonly running: boolean;
}) {
  const [isBusy, setIsBusy] = useState(false);
  const detail = getConstructRowDetail(row);
  const offer = row.provisionStale || row.t3UpdateAvailable;
  const action = getConstructRowAction(row);
  const connectPairing = useAtomCommand(connectPairingAtom, { reportFailure: false });
  const { environments } = useEnvironments();

  const link = useCallback(async () => {
    const bridge = window.desktopBridge;
    if (!bridge || row.instanceName === null || isBusy) return;
    if (typeof bridge.linkConstructInstance !== "function") {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: `Could not link ${row.instanceName}`,
          description: "Pair the VM from the Construct panel instead.",
        }),
      );
      return;
    }
    setIsBusy(true);
    try {
      const name = row.instanceName;
      // T3 refuses a new address for a saved environment unless the pairing names it, so
      // the user confirms that the environment the VM reports is the one to extend.
      const outcome = await linkConstructInstance({
        bridge,
        name,
        connectPairing,
        savedEnvironments: environments.map((environment) => environment.entry),
        confirmRoute: async (saved) =>
          (await requestConfirmDialog(
            `${name} reports itself as "${saved.label}", which this app has already saved` +
              (saved.previousAddress === null ? "" : ` at ${saved.previousAddress}`) +
              `. Add ${saved.address} as a route of "${saved.label}"?`,
          )) ?? false,
      });
      if (outcome.ok) {
        const saved = outcome.savedRoute;
        toastManager.add(
          stackedThreadToast({
            type: "success",
            title: `Linked ${name}`,
            description:
              saved === undefined
                ? "Added as a remote environment."
                : `${saved.address} is now a route of "${saved.label}".` +
                  (saved.previousAddress === null
                    ? ""
                    : ` Its old address ${saved.previousAddress} stays saved until you remove it in Settings → Connections.`),
          }),
        );
      } else if (!outcome.interrupted) {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: `Could not link ${row.instanceName}`,
            description: outcome.error,
          }),
        );
      }
    } finally {
      setIsBusy(false);
    }
  }, [connectPairing, environments, isBusy, row.instanceName]);

  return (
    <div className="group flex min-h-19 items-start gap-3 rounded-md px-3 py-2 transition-colors hover:bg-foreground/4">
      <span className="mt-0.5 inline-flex size-4 shrink-0 items-center justify-center text-muted-foreground">
        <ServerCogIcon aria-hidden className="size-4" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 items-center gap-2">
          <span className="truncate text-sm font-medium text-foreground">{row.label}</span>
          <code className="text-xs text-muted-foreground">
            {row.host}
            {row.port === null ? "" : `:${row.port}`}
          </code>
          {offer ? (
            <span
              role="img"
              aria-label={action === "update-t3" ? "T3 Code update available" : "Reprovision available"}
              className="inline-flex shrink-0"
            >
              <ArrowUpCircleIcon className="size-3.5 text-update-foreground" />
            </span>
          ) : null}
        </span>
        <span className="mt-0.5 flex items-start gap-1.5 text-[13px] leading-[1.45] text-muted-foreground/80">
          <span className="line-clamp-2 [overflow-wrap:anywhere]">{detail}</span>
        </span>
      </span>
      <span className="flex h-5 shrink-0 items-center gap-2">
        {row.instanceName === null ? null : (
          <ConstructSettingsButton instanceName={row.instanceName} state={row.settingsButton} />
        )}
        {row.linked && instance !== null ? (
          <ConstructRelinkButton
            environmentId={row.id as EnvironmentId}
            instance={instance}
            disabled={!row.canReprovision || running}
          />
        ) : null}
        {row.instanceName === null || row.linked ? null : (
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={isBusy || !row.canLink || disabledReason !== null}
            title={disabledReason ?? (row.canLink ? undefined : row.note)}
            onClick={() => void link()}
            aria-label={`Link ${row.instanceName}`}
          >
            {isBusy ? <LoaderIcon className={cn("size-3", "animate-spin")} /> : null}
            Link
          </Button>
        )}
      </span>
    </div>
  );
}

/**
 * **Re-link** for a linked Construct VM whose server refused the saved credential (T3's
 * connection is blocked with cause `authentication`): the manual counterpart of the
 * automatic credential re-link (ConstructAutoLink.tsx). The VM mints a new pairing link and
 * its token replaces the credential of the paired route in place, so the user does not have
 * to remove the environment in Settings → Connections first. Renders nothing otherwise.
 */
export function ConstructRelinkButton({
  environmentId,
  instance,
  disabled,
}: {
  readonly environmentId: EnvironmentId;
  readonly instance: ConstructInstanceInfo;
  readonly disabled: boolean;
}) {
  const isBusy = useSyncExternalStore(
    subscribeConstructRelinkRunning,
    () => isConstructRelinkRunning(instance.name),
    () => false,
  );
  const connectPairing = useAtomCommand(connectPairingAtom, { reportFailure: false });
  const { environments } = useEnvironments();
  const connection = AsyncResult.getOrElse(
    useAtomValue(environmentCatalog.stateAtom(environmentId)),
    () => null,
  );
  const authFailed = constructConnectionAuthFailed(connection);
  const environment = environments.find((entry) => String(entry.environmentId) === String(environmentId));
  const baseUrl = environment === undefined ? null : constructPairedRouteUrl(environment.entry);

  const relink = useCallback(async () => {
    const bridge = window.desktopBridge;
    if (!bridge || isConstructRelinkRunning(instance.name)) return;
    const fail = (description: string) =>
      toastManager.add(
        stackedThreadToast({ type: "error", title: `Could not re-link ${instance.name}`, description }),
      );
    if (typeof bridge.linkConstructInstance !== "function") {
      fail("Pair the VM from the Construct panel instead.");
      return;
    }
    if (baseUrl === null) {
      fail("This connection has no paired address to renew. Pair again from Settings → Connections.");
      return;
    }
    const outcome = await relinkConstructCredential({
      bridge,
      instance,
      environmentId,
      baseUrl,
      connectPairing,
    });
    if (outcome.ok) {
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: `Re-linked ${instance.name}`,
          description: "This app paired with the VM again.",
        }),
      );
    } else if (!outcome.interrupted) {
      fail(outcome.error);
    }
  }, [baseUrl, connectPairing, environmentId, instance]);

  if (!authFailed || baseUrl === null) return null;
  return (
    <Button
      type="button"
      size="xs"
      variant="outline"
      disabled={isBusy || disabled}
      title="The VM refused this app's saved credential. Pair with it again."
      onClick={() => void relink()}
      aria-label={`Re-link ${instance.name}`}
    >
      {isBusy ? <LoaderIcon className={cn("size-3", "animate-spin")} /> : null}
      Re-link
    </Button>
  );
}

function ConstructSettingsButton({
  instanceName,
  state,
}: {
  readonly instanceName: string | null;
  readonly state: ReturnType<typeof planConstructSettingsButton>;
}) {
  const open = async () => {
    try {
      if (!(await window.desktopBridge?.openConstructCompanion(instanceName))) {
        throw new Error("The Construct Companion could not be opened.");
      }
    } catch (error) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "Could not open Construct Companion",
          description: error instanceof Error ? error.message : "Launch failed.",
        }),
      );
    }
  };
  return (
    <Tooltip>
      <TooltipTrigger render={<span className="inline-flex" />}>
        <Button
          type="button"
          size="xs"
          variant="outline"
          disabled={state.disabled}
          onClick={() => void open()}
          aria-label={instanceName === null ? "Construct settings" : `Settings for ${instanceName}`}
        >
          Settings
        </Button>
      </TooltipTrigger>
      <TooltipPopup>
        {state.tooltip ??
          (instanceName === null ? "Open Construct panel" : `Open settings for ${instanceName}`)}
      </TooltipPopup>
    </Tooltip>
  );
}
