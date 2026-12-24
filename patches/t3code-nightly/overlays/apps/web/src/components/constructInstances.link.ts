import {
  type ConnectionCatalogEntry,
  connectionRouteAddress,
  connectionRouteId,
  connectionRoutes,
  credentialConnectionId,
  isLearned,
} from "@t3tools/client-runtime/connection";
import type { ConstructT3LinkInfo, DesktopBridge } from "@t3tools/contracts/ipc";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { getPairingTokenFromUrl } from "@t3tools/shared/remote";
import * as Option from "effect/Option";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";

/**
 * Link ONE Construct instance's T3 server as a remote environment of this app (plan
 * §4.12 "T3 Desktop topology", auto-link). Shared by the automatic path
 * (ConstructAutoLink.tsx) and the Providers row's Link button so both do exactly the
 * same three steps:
 *
 *   1. ask the main process for a one-time pairing link — it runs
 *      Get-ConstructT3PairingLink.ps1 hidden, which mints the link on the VM over SSH,
 *   2. register the remote through the app's own connect command (what the Connections
 *      dialog does when a link is pasted; the environment takes the remote's own label).
 *      T3 refuses a plain link to an environment the app has already saved under another
 *      address (the VM's address changed). The Link button can then add the address as a
 *      route of that environment, as T3's "Add route" does, once the user confirms it;
 *      the automatic path does not,
 *   3. report the outcome back so the instance's state file remembers it — done once,
 *      backed off after a failure, and never re-added after the user removes it.
 *
 * Resolves with the outcome; never rejects. A step-2 interruption (the app is closing)
 * records nothing, so the next start tries again; a route the user declines records nothing
 * either.
 */
export type ConstructLinkBridge = Pick<
  DesktopBridge,
  "linkConstructInstance" | "recordConstructInstanceT3Link"
>;

/** The app's own connect command (`connectPairing` in ~/connection/onboarding): it fetches
 *  the remote's descriptor, bootstraps the bearer session and persists the environment,
 *  resolving with the new environment's id. The environment's label is the remote's own
 *  (its descriptor), the same as when a link is pasted into the Connections dialog. */
export type ConstructConnectPairing = (
  input:
    | { readonly pairingUrl: string; readonly expectedEnvironmentId?: EnvironmentId }
    | {
        readonly host: string;
        readonly pairingCode: string;
        readonly expectedEnvironmentId: EnvironmentId;
      },
) => Promise<AtomCommandResult<unknown, unknown>>;

export type ConstructLinkOutcome =
  | {
      readonly ok: true;
      readonly environmentId: string;
      readonly baseUrl: string | null;
      /** Set when the link was paired as a route of an environment the app had saved. */
      readonly savedRoute?: ConstructSavedRoute;
      /** Set by relinkConstructInstance: whether the updated t3Link marker was persisted. */
      readonly markerWritten?: boolean;
    }
  | { readonly ok: false; readonly error: string; readonly interrupted: boolean };

/** A link at a new address whose server reports itself as an environment the app has
 *  saved: the link's address, the saved environment's label, and the address its paired
 *  route uses (null when it has no paired bearer route). */
export interface ConstructSavedRoute {
  readonly address: string;
  readonly label: string;
  readonly previousAddress: string | null;
}

/** The origin a pairing link names (the token rides in the fragment); null when the
 *  link is not an http(s) URL. Pure. */
export function constructPairingLinkOrigin(pairUrl: string): string | null {
  try {
    const url = new URL(pairUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.origin;
  } catch {
    return null;
  }
}

/** The one-time token a pairing link carries (upstream's own reading of it); null when
 *  it carries none or is not a URL. Pure. */
export function constructPairingLinkToken(pairUrl: string): string | null {
  try {
    return getPairingTokenFromUrl(new URL(pairUrl));
  } catch {
    return null;
  }
}

/**
 * Where a new token for this environment belongs: the address of the paired bearer route
 * whose stored credential the environment's preferred route uses. The preferred route is
 * no guide by itself — T3 saves the LAN addresses a server reports as learned routes ahead
 * of the paired one, and they borrow its credential. Null when that credential is not a
 * paired bearer route's (T3 Connect, SSH), which a pairing link cannot replace. Pure.
 */
export function constructPairedRouteUrl(entry: ConnectionCatalogEntry): string | null {
  const routes = connectionRoutes(entry);
  const preferred = routes[0];
  if (preferred === undefined) return null;
  const ownerId = credentialConnectionId(connectionRouteId(preferred.target));
  const owner = routes.find(
    (route) =>
      route.target._tag === "BearerConnectionTarget" &&
      !isLearned(route) &&
      connectionRouteId(route.target) === ownerId,
  );
  const profile = owner === undefined ? null : Option.getOrNull(owner.profile);
  return profile?._tag === "BearerConnectionProfile" && profile.authorization !== "t3-connect"
    ? profile.httpBaseUrl
    : null;
}

/** The environment id a T3 server reports at `/.well-known/t3/environment`, the descriptor
 *  T3 reads before it pairs; null when the server does not answer with one. */
export async function constructServerEnvironmentId(
  baseUrl: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string | null> {
  try {
    const response = await fetchImpl(new URL("/.well-known/t3/environment", baseUrl), {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) return null;
    const descriptor: unknown = await response.json();
    const environmentId =
      typeof descriptor === "object" && descriptor !== null && "environmentId" in descriptor
        ? descriptor.environmentId
        : null;
    return typeof environmentId === "string" && environmentId !== "" ? environmentId : null;
  } catch {
    return null;
  }
}

function marker(
  status: ConstructT3LinkInfo["status"],
  over: Partial<Omit<ConstructT3LinkInfo, "status" | "at">>,
  now: () => string,
): ConstructT3LinkInfo {
  return {
    status,
    at: now(),
    environmentId: over.environmentId ?? null,
    baseUrl: over.baseUrl ?? null,
    error: over.error ?? null,
  };
}

export async function linkConstructInstance(input: {
  readonly bridge: ConstructLinkBridge;
  readonly name: string;
  readonly connectPairing: ConstructConnectPairing;
  /** The app's saved environments, and the user's answer to pairing the link as a route
   *  of the one its server reports itself as. T3 refuses a new address for a saved
   *  environment unless the pairing names it; without both, a link is never a route. */
  readonly savedEnvironments?: ReadonlyArray<ConnectionCatalogEntry>;
  readonly confirmRoute?: (route: ConstructSavedRoute) => Promise<boolean>;
  readonly fetch?: typeof fetch;
  readonly now?: () => string;
}): Promise<ConstructLinkOutcome> {
  const now = input.now ?? (() => new Date().toISOString());
  const record = async (link: ConstructT3LinkInfo) => {
    try {
      await input.bridge.recordConstructInstanceT3Link(input.name, link);
    } catch {
      // The marker is bookkeeping; the link itself already happened (or failed).
    }
  };

  let minted: Awaited<ReturnType<ConstructLinkBridge["linkConstructInstance"]>>;
  try {
    minted = await input.bridge.linkConstructInstance(input.name);
  } catch (error) {
    minted = { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  if (!minted.ok) {
    await record(marker("failed", { error: minted.error }, now));
    return { ok: false, error: minted.error, interrupted: false };
  }

  const baseUrl = constructPairingLinkOrigin(minted.pairUrl);
  const confirmRoute = input.confirmRoute;
  const savedEnvironments = input.savedEnvironments ?? [];
  const serverEnvironmentId =
    baseUrl === null || savedEnvironments.length === 0 || confirmRoute === undefined
      ? null
      : await constructServerEnvironmentId(baseUrl, input.fetch);
  // The app's own backend is never a VM's environment.
  const saved =
    savedEnvironments.find(
      (entry) =>
        entry.target._tag !== "PrimaryConnectionTarget" &&
        String(entry.target.environmentId) === serverEnvironmentId,
    ) ?? null;
  // An environment that already has a route to the link's address takes the plain link:
  // T3 accepts it and replaces that route's credential in place.
  const knownAddress =
    saved !== null &&
    connectionRoutes(saved).some((route) => {
      const address = connectionRouteAddress(route);
      return address !== null && constructPairingLinkOrigin(address) === baseUrl;
    });
  const routeOf =
    saved === null || baseUrl === null || knownAddress
      ? null
      : {
          environmentId: saved.target.environmentId,
          route: {
            address: baseUrl,
            label: saved.target.label,
            previousAddress: constructPairedRouteUrl(saved),
          } satisfies ConstructSavedRoute,
        };
  if (routeOf !== null && (confirmRoute === undefined || !(await confirmRoute(routeOf.route)))) {
    return { ok: false, error: "The link was cancelled.", interrupted: true };
  }
  const result = await input.connectPairing(
    routeOf === null
      ? { pairingUrl: minted.pairUrl }
      : { pairingUrl: minted.pairUrl, expectedEnvironmentId: routeOf.environmentId },
  );
  if (result._tag === "Failure") {
    if (isAtomCommandInterrupted(result)) {
      return { ok: false, error: "The link was interrupted.", interrupted: true };
    }
    const cause = squashAtomCommandFailure(result);
    const message = cause instanceof Error ? cause.message : "Could not add the remote.";
    await record(marker("failed", { baseUrl, error: message }, now));
    return { ok: false, error: message, interrupted: false };
  }

  const environmentId = String(result.value);
  await record(marker("linked", { environmentId, baseUrl }, now));
  return routeOf === null
    ? { ok: true, environmentId, baseUrl }
    : { ok: true, environmentId, baseUrl, savedRoute: routeOf.route };
}

/**
 * Pair a LINKED remote again (constructInstances.logic.ts planConstructRelink): the VM's
 * T3 now grants permissions the saved credential predates. The instance mints a link the
 * same way linkConstructInstance's step 1 does, but its token is redeemed at the paired
 * route's own address (constructPairedRouteUrl), so T3 replaces that route's credential in
 * place instead of adding a second address next to it, and only if that address still
 * reaches the same environment. Only a success touches the marker; a failure is retried on the next app
 * start. Resolves with the outcome; never rejects.
 */
export async function relinkConstructInstance(input: {
  readonly bridge: ConstructLinkBridge;
  readonly name: string;
  readonly environmentId: EnvironmentId;
  readonly baseUrl: string;
  readonly connectPairing: ConstructConnectPairing;
  readonly now?: () => string;
}): Promise<ConstructLinkOutcome> {
  const now = input.now ?? (() => new Date().toISOString());
  let minted: Awaited<ReturnType<ConstructLinkBridge["linkConstructInstance"]>>;
  try {
    minted = await input.bridge.linkConstructInstance(input.name);
  } catch (error) {
    minted = { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  if (!minted.ok) return { ok: false, error: minted.error, interrupted: false };
  const token = constructPairingLinkToken(minted.pairUrl);
  if (token === null) {
    return { ok: false, error: "The pairing link carried no token.", interrupted: false };
  }

  const result = await input.connectPairing({
    host: input.baseUrl,
    pairingCode: token,
    expectedEnvironmentId: input.environmentId,
  });
  if (result._tag === "Failure") {
    if (isAtomCommandInterrupted(result)) {
      return { ok: false, error: "The link was interrupted.", interrupted: true };
    }
    const cause = squashAtomCommandFailure(result);
    const message = cause instanceof Error ? cause.message : "Could not pair again.";
    return { ok: false, error: message, interrupted: false };
  }

  const environmentId = String(result.value);
  let markerWritten = false;
  try {
    markerWritten =
      (await input.bridge.recordConstructInstanceT3Link(
        input.name,
        marker("linked", { environmentId, baseUrl: input.baseUrl }, now),
      )) !== false;
  } catch {
    // The marker is bookkeeping; the new credential is already saved.
    markerWritten = false;
  }
  return { ok: true, environmentId, baseUrl: input.baseUrl, markerWritten };
}
