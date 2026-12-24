import { useAtomValue } from "@effect/atom-react";
import { sessionHasLegacyPermissions } from "@t3tools/contracts/auth";
import type { ConstructInstanceInfo } from "@t3tools/contracts/ipc";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { environmentCatalog } from "~/connection/catalog";
import { connectPairing as connectPairingAtom } from "~/connection/onboarding";
import { isElectron } from "../env";
import { setLocalStorageItem } from "../hooks/useLocalStorage";
import { useDesktopUpdateState } from "../state/desktopUpdate";
import { useEnvironments } from "../state/environments";
import { environmentSession } from "../state/session";
import { useAtomCommand } from "../state/use-atom-command";
import {
  CONSTRUCT_LINKED_TARGET_KIND,
  constructCanPairVms,
  constructConnectionAuthFailed,
  constructEnvironmentConnected,
  constructLinkMarkerKey,
  constructLinkedRemotes,
  constructRelinkCandidates,
  planConstructAuthRelink,
  planConstructAutoLink,
  planConstructRelink,
} from "./constructInstances.logic";
import {
  constructPairedRouteUrl,
  linkConstructInstance,
  relinkConstructInstance,
  type ConstructLinkOutcome,
} from "./constructInstances.link";
import { setConstructLinkedRemotes } from "./constructUpdate";
import { getConstructUpdateInfo } from "./constructUpdate.logic";
import { stackedThreadToast, toastManager } from "./ui/toast";

/**
 * Auto-link (plan §4.12 "T3 Desktop topology"): every Construct VM of this PC that runs
 * T3 and is not yet one of this app's remote environments gets linked on its own — the
 * default local VM included. Runs off the same facts the Providers page renders (the
 * Construct update state's instances + the app's environment list), through
 * planConstructAutoLink's rule: never twice, never a connection the user removed,
 * backed off after a failure, nothing while a Construct script runs.
 *
 * One attempt per instance per app session: the marker the main process records is
 * what the NEXT session consults, and an attempt whose marker could not be written must
 * not loop meanwhile. Mounted at the root; renders nothing, and nothing in browsers or
 * stock builds.
 *
 * Re-link: a linked remote of an instance whose session still has T3's old permission
 * set (the VM's T3 was upgraded under the old link) is paired again the same way, once
 * per app session (planConstructRelink). Construct handles those, so upstream's
 * "Permissions have changed … pair again" notice is dismissed for them.
 *
 * A linked remote of an instance whose server refused the saved credential (T3 blocks the
 * connection with cause `authentication`, "The environment credential is invalid.") is
 * paired again the same way, once per environment until it connects again or its
 * instance's link marker changes (planConstructAuthRelink), so a re-link that fails is
 * not repeated in a loop. The Providers row's Re-link does the same by hand.
 */
export function ConstructAutoLink() {
  return isElectron ? <ConstructAutoLinkContent /> : null;
}

/** Credential re-links tried in this app session: environment id → the instance's link
 *  marker (constructLinkMarkerKey) at the time. The Providers row's Re-link records its
 *  attempts here too (relinkConstructCredential), so the automatic one does not run beside
 *  it, and a manual attempt that succeeds re-arms the automatic one once it connects. */
const authRelinkAttempted = new Map<string, string>();

/** Shared synchronous per-VM in-flight guard across all re-link paths (legacy-permissions
 *  auto-relink, refused-credential auto-relink, and the manual Re-link button). */
const relinkRunning = new Set<string>();
const relinkRunningListeners = new Set<() => void>();

function notifyRelinkRunning(): void {
  for (const listener of relinkRunningListeners) listener();
}

export function subscribeConstructRelinkRunning(listener: () => void): () => void {
  relinkRunningListeners.add(listener);
  return () => {
    relinkRunningListeners.delete(listener);
  };
}

export function isConstructRelinkRunning(name: string): boolean {
  return relinkRunning.has(name);
}

/** Forget a credential re-link attempt: the environment connected again (or, in tests, all). */
export function resetConstructAuthRelink(environmentId?: string): void {
  if (environmentId === undefined) {
    authRelinkAttempted.clear();
    if (relinkRunning.size > 0) {
      relinkRunning.clear();
      notifyRelinkRunning();
    }
  } else {
    authRelinkAttempted.delete(environmentId);
  }
}

/**
 * Pair a remote whose server refused its credential again (relinkConstructInstance), and
 * record the attempt against the instance's current link marker. The marker a successful
 * re-link writes is not a newer pairing from elsewhere, so when that write succeeds it is
 * recorded as well; if the marker write fails, the original stored marker stays recorded so
 * the next refresh does not re-arm another automatic attempt. Should the server still refuse
 * the credential, the attempt stays spent (unless the environment connected in the meantime,
 * which cleared it). An interrupted attempt is forgotten.
 */
export async function relinkConstructCredential(input: {
  readonly bridge: Parameters<typeof relinkConstructInstance>[0]["bridge"];
  readonly instance: ConstructInstanceInfo;
  readonly environmentId: EnvironmentId;
  readonly baseUrl: string;
  readonly connectPairing: Parameters<typeof relinkConstructInstance>[0]["connectPairing"];
}): Promise<ConstructLinkOutcome> {
  const name = input.instance.name;
  if (relinkRunning.has(name)) {
    return { ok: false, error: "A re-link is already in progress.", interrupted: true };
  }
  const key = String(input.environmentId);
  relinkRunning.add(name);
  notifyRelinkRunning();
  authRelinkAttempted.set(key, constructLinkMarkerKey(input.instance));
  const at = new Date().toISOString();
  try {
    const outcome = await relinkConstructInstance({
      bridge: input.bridge,
      name,
      environmentId: input.environmentId,
      baseUrl: input.baseUrl,
      connectPairing: input.connectPairing,
      now: () => at,
    });
    if (outcome.ok && outcome.markerWritten && authRelinkAttempted.has(key)) {
      authRelinkAttempted.set(
        key,
        constructLinkMarkerKey({
          t3Link: { status: "linked", at, environmentId: outcome.environmentId, baseUrl: null, error: null },
        }),
      );
    }
    if (!outcome.ok && outcome.interrupted) authRelinkAttempted.delete(key);
    return outcome;
  } finally {
    relinkRunning.delete(name);
    notifyRelinkRunning();
  }
}

function ConstructAutoLinkContent() {
  const state = useDesktopUpdateState();
  const info = getConstructUpdateInfo(state);
  const { environments } = useEnvironments();
  const connectPairing = useAtomCommand(connectPairingAtom, { reportFailure: false });
  const attemptedRef = useRef(new Set<string>());
  const relinkAttemptedRef = useRef(new Set<string>());
  const [legacy, setLegacy] = useState<ReadonlySet<string>>(() => new Set());
  const [authFailed, setAuthFailed] = useState<ReadonlySet<string>>(() => new Set());
  const reportLegacy = useCallback((environmentId: string, isLegacy: boolean) => {
    setLegacy((current) => {
      if (current.has(environmentId) === isLegacy) return current;
      const next = new Set(current);
      if (isLegacy) next.add(environmentId);
      else next.delete(environmentId);
      return next;
    });
  }, []);
  const reportConnection = useCallback((environmentId: string, failed: boolean, connected: boolean) => {
    if (connected) resetConstructAuthRelink(environmentId);
    setAuthFailed((current) => {
      if (current.has(environmentId) === failed) return current;
      const next = new Set(current);
      if (failed) next.add(environmentId);
      else next.delete(environmentId);
      return next;
    });
  }, []);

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

  // The update control's Construct actions target these connections.
  useEffect(() => setConstructLinkedRemotes(remotes), [remotes]);

  // The same remotes, at the address of the route they were PAIRED at (the re-link's).
  const pairedRemotes = useMemo(
    () =>
      environments.flatMap((environment) => {
        if (environment.entry.target._tag !== CONSTRUCT_LINKED_TARGET_KIND) return [];
        const baseUrl = constructPairedRouteUrl(environment.entry);
        return baseUrl === null ? [] : [{ id: String(environment.environmentId), baseUrl }];
      }),
    [environments],
  );

  const canLink = typeof window.desktopBridge?.linkConstructInstance === "function";
  // The remotes this PC's Construct would pair again: only their sessions are probed.
  const managedEnvironmentIds = useMemo(() => {
    if (!canLink || info === null || !constructCanPairVms(info)) return [];
    const ids = new Set(
      constructRelinkCandidates(pairedRemotes, info.instances).map((candidate) => candidate.environmentId),
    );
    return environments
      .map((environment) => environment.environmentId)
      .filter((environmentId) => ids.has(String(environmentId)));
  }, [canLink, environments, info, pairedRemotes]);

  useEffect(() => {
    const bridge = window.desktopBridge;
    if (!bridge || info === null) return;
    if (typeof bridge.linkConstructInstance !== "function") return;
    const names = planConstructAutoLink({
      info,
      remotes,
      inFlight: attemptedRef.current,
      now: Date.now(),
    });
    for (const name of names) {
      attemptedRef.current.add(name);
      void linkConstructInstance({ bridge, name, connectPairing }).then((outcome) => {
        if (outcome.ok) {
          toastManager.add(
            stackedThreadToast({
              type: "success",
              title: `Linked ${name}`,
              description: `The Construct VM "${name}" was added as a remote environment. It reconnects on app startup.`,
            }),
          );
          return;
        }
        if (outcome.interrupted) {
          // The app is closing; the next start tries again.
          attemptedRef.current.delete(name);
          return;
        }
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: `Could not link ${name}`,
            description: `${outcome.error} Retry from Settings → Providers → Construct.`,
          }),
        );
      });
    }
  }, [connectPairing, info, remotes]);

  useEffect(() => {
    const bridge = window.desktopBridge;
    if (!bridge || info === null) return;
    if (typeof bridge.linkConstructInstance !== "function") return;
    const plans = planConstructRelink({
      info,
      remotes: pairedRemotes,
      legacy,
      inFlight: new Set([...relinkAttemptedRef.current, ...relinkRunning]),
    });
    for (const plan of plans) {
      const environmentId = managedEnvironmentIds.find((id) => String(id) === plan.environmentId);
      if (environmentId === undefined || relinkRunning.has(plan.name)) continue;
      relinkAttemptedRef.current.add(plan.name);
      relinkRunning.add(plan.name);
      notifyRelinkRunning();
      void relinkConstructInstance({
        bridge,
        name: plan.name,
        environmentId,
        baseUrl: plan.baseUrl,
        connectPairing,
      }).then((outcome) => {
        relinkRunning.delete(plan.name);
        notifyRelinkRunning();
        if (outcome.ok) {
          toastManager.add(
            stackedThreadToast({
              type: "success",
              title: `Updated permissions for ${plan.name}`,
              description: `T3 Code on the Construct VM "${plan.name}" changed its permissions, so this app paired with it again.`,
            }),
          );
          return;
        }
        if (outcome.interrupted) {
          relinkAttemptedRef.current.delete(plan.name);
          return;
        }
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: `Could not update permissions for ${plan.name}`,
            description: `${outcome.error} Pair again from Settings → Connections.`,
          }),
        );
      });
    }
  }, [connectPairing, info, legacy, managedEnvironmentIds, pairedRemotes]);

  useEffect(() => {
    const bridge = window.desktopBridge;
    if (!bridge || info === null) return;
    if (typeof bridge.linkConstructInstance !== "function") return;
    const plans = planConstructAuthRelink({
      info,
      remotes: pairedRemotes,
      authFailed,
      attempted: authRelinkAttempted,
      inFlight: relinkRunning,
    });
    for (const plan of plans) {
      const environmentId = managedEnvironmentIds.find((id) => String(id) === plan.environmentId);
      const instance = info.instances.find((entry) => entry.name === plan.name);
      if (environmentId === undefined || instance === undefined || relinkRunning.has(plan.name)) continue;
      void relinkConstructCredential({
        bridge,
        instance,
        environmentId,
        baseUrl: plan.baseUrl,
        connectPairing,
      }).then((outcome) => {
        if (outcome.ok) {
          toastManager.add(
            stackedThreadToast({
              type: "success",
              title: `Re-linked ${plan.name}`,
              description: `The Construct VM "${plan.name}" refused this app's saved credential, so this app paired with it again.`,
            }),
          );
          return;
        }
        if (outcome.interrupted) return;
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: `Could not re-link ${plan.name}`,
            description: `${outcome.error} Retry with Re-link in Settings → Providers → Construct.`,
          }),
        );
      });
    }
  }, [authFailed, connectPairing, info, managedEnvironmentIds, pairedRemotes]);

  return managedEnvironmentIds.map((environmentId) => (
    <ConstructLegacySessionProbe
      key={environmentId}
      environmentId={environmentId}
      onReport={reportLegacy}
      onConnection={reportConnection}
    />
  ));
}

/**
 * Reports whether one Construct-managed remote's session still has T3's old permission
 * set — the same test upstream's PermissionUpdateNotice makes — and whether its server
 * refused the saved credential (constructConnectionAuthFailed) or it is connected. That notice subscribes to
 * the session atoms outside React and asks as soon as a session settles, so the
 * dismissal (upstream's own key) is written as soon as the remote mounts here, ahead of
 * its session: the notice does not ask the user to pair a Construct VM by hand.
 */
function ConstructLegacySessionProbe({
  environmentId,
  onReport,
  onConnection,
}: {
  environmentId: EnvironmentId;
  onReport: (environmentId: string, legacy: boolean) => void;
  onConnection: (environmentId: string, authFailed: boolean, connected: boolean) => void;
}) {
  const session = useAtomValue(environmentSession.sessionStateAtom(environmentId));
  const connection = AsyncResult.getOrElse(
    useAtomValue(environmentCatalog.stateAtom(environmentId)),
    () => null,
  );
  const authFailed = constructConnectionAuthFailed(connection);
  const connected = connection?.phase === "connected";
  const legacy =
    session._tag === "Success" && !session.waiting && sessionHasLegacyPermissions(session.value);
  useLayoutEffect(() => {
    try {
      setLocalStorageItem(`t3code:permission-update:v1:${environmentId}`, true, Schema.Boolean);
    } catch {
      // Then upstream's notice shows as well; the re-link does not depend on it.
    }
  }, [environmentId]);
  useLayoutEffect(() => {
    onReport(String(environmentId), legacy);
  }, [environmentId, legacy, onReport]);
  useLayoutEffect(() => {
    onConnection(String(environmentId), authFailed, connected);
  }, [environmentId, authFailed, connected, onConnection]);
  return null;
}
