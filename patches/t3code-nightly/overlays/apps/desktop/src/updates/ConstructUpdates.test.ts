// @effect-diagnostics nodeBuiltinImport:off - the fakes cast an EventEmitter child to the
// spawn type the updater launches host scripts with; the tests never spawn real processes.
import { EventEmitter } from "node:events";
import type { spawn as nodeSpawn } from "node:child_process";
import { assert, describe, it } from "@effect/vitest";
import type { ConstructUpdateInfo, DesktopUpdateState } from "@t3tools/contracts/ipc";

import {
  applyConstructInfoToState,
  checkConstructUpdates,
  constructAvailableVersionLabel,
  constructT3BaseVersion,
  constructReprovisionIdentityArgs,
  constructSupportsInstanceName,
  constructUpdateFromManifest,
  constructManifestUrl,
  constructT3BuildFromManifest,
  fetchConstructJson,
  DEFAULT_CONSTRUCT_VM_TARGET,
  deriveConstructUpdateInfo,
  findConstructScriptsDir,
  resolveConstructCompanionPath,
  findConstructCompanion,
  openConstructCompanion,
  isConstructManagedBuild,
  isConstructProvisionStale,
  isNewerConstructT3Build,
  isNewerConstructT3Version,
  collectConstructInstances,
  planConstructInstanceLaunch,
  planConstructLaunch,
  constructInstanceStatePath,
  readConstructInstanceState,
  readConstructInstances,
  readConstructInstancesFromRegistry,
  readConstructMarkers,
  readConstructMarkersFromDir,
  readConstructVmTarget,
  readConstructVmTargetFromRegistry,
  resolveConstructAction,
  resolveConstructT3Channel,
  selectConstructNightlyManifestUrl,
  CONSTRUCT_PAIRING_LINK_SCRIPT,
  constructT3LinkStorePath,
  parseConstructPairingLinkOutput,
  planConstructPairingLink,
  readConstructT3Link,
  recordConstructInstanceT3Link,
  type ConstructFileSystem,
  type ConstructJsonResponse,
} from "./ConstructUpdates.ts";

const join = (...parts: string[]) => parts.join("\\");

const INSTALLED = "dc44958114c7c43145c8f7830f6185235a1d752b";
const PROVISIONED = "b262652aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const LOCAL_APP_DATA = "C:\\Users\\alice\\AppData\\Local";
const SCRIPTS_DIR = `${LOCAL_APP_DATA}\\The-Construct\\permissionBRICK-The-Construct-main\\The-Construct-main`;

function makeFs(input: {
  readonly dirs?: Record<string, ReadonlyArray<string>>;
  readonly files?: Record<string, { mtime: number; text?: string }>;
}): ConstructFileSystem {
  const dirs = input.dirs ?? {};
  const files = input.files ?? {};
  return {
    listDirectories: (dir) => dirs[dir] ?? [],
    fileMtimeMs: (path) => files[path]?.mtime ?? null,
    readTextFile: (path) => files[path]?.text ?? null,
  };
}

function installedFs(settings: unknown, extraFiles: Record<string, { mtime: number }> = {}) {
  const container = `${LOCAL_APP_DATA}\\The-Construct`;
  const slug = `${container}\\permissionBRICK-The-Construct-main`;
  const older = `${container}\\some-fork-main\\The-Construct-main`;
  return makeFs({
    dirs: {
      [container]: [slug, `${container}\\artifacts`, `${container}\\some-fork-main`],
      [slug]: [SCRIPTS_DIR],
      [`${container}\\some-fork-main`]: [older],
      [`${container}\\artifacts`]: [`${container}\\artifacts\\t3code`],
    },
    files: {
      [`${SCRIPTS_DIR}\\Auto-Install.ps1`]: { mtime: 200 },
      [`${older}\\Auto-Install.ps1`]: { mtime: 100 },
      [`${SCRIPTS_DIR}\\.construct-settings.json`]: { mtime: 200, text: JSON.stringify(settings) },
      [`${SCRIPTS_DIR}\\Update-T3Code.ps1`]: { mtime: 200 },
      [`${SCRIPTS_DIR}\\Update-Construct.ps1`]: { mtime: 200 },
      ...extraFiles,
    },
  });
}

function fetcher(responses: Record<string, ConstructJsonResponse | null>) {
  const calls: string[] = [];
  const fetchJson = async (url: string) => {
    calls.push(url);
    return url in responses ? responses[url]! : null;
  };
  return { fetchJson, calls };
}

const MANIFEST_URL = "https://github.com/permissionBRICK/The-Construct/releases/latest/download/manifest.json";
const LATEST = "f".repeat(40);
const published = (commit = LATEST) => ({
  schemaVersion: 1, repository: "permissionBRICK/The-Construct", ref: "refs/heads/main",
  commit, releaseTag: `host-${commit}`, sourceAsset: `construct-source-${commit}.zip`,
  sourceSha256: "a".repeat(64), sourceSizeBytes: 100,
  payloadAsset: `construct-host-${commit.slice(0, 7)}-win-x64.zip`,
  payloadSha256: "b".repeat(64), payloadSizeBytes: 200,
});
const invalidManifests = [
  null, {}, { schemaVersion: 2 },
  ...[
    { schemaVersion: 2 }, { repository: "evil/repo" }, { ref: "refs/heads/dev" },
    { commit: "bad" }, { commit: "F".repeat(40) }, { releaseTag: "moving" },
    { sourceAsset: "../source.zip" }, { payloadAsset: "construct-host-fffffff-linux-x64.zip" },
    { sourceSha256: "bad" }, { payloadSha256: "bad" },
    ...["sourceSizeBytes", "payloadSizeBytes"].flatMap((field) =>
      [0, -1, 1.5, "100", 1073741825].map((size) => ({ [field]: size }))),
  ].map((change) => ({ ...published(), ...change })),
];
const APP_VERSION = "0.0.38-construct.bb8cb346";
const T3_STABLE_URL =
  "https://github.com/permissionBRICK/construct-t3-builds/releases/latest/download/manifest.json";
const T3_RELEASES_URL =
  "https://api.github.com/repos/permissionBRICK/construct-t3-builds/releases?per_page=100&page=1";
// A published Construct T3 build's manifest, reduced to what the app reads.
const t3Build = (desktopVersion: string): ConstructJsonResponse => {
  const version = desktopVersion.replace(/-construct\.[0-9a-f]+$/, "");
  return {
    status: 200,
    json: { version, channel: version.includes("nightly") ? "nightly" : "stable", desktopVersion },
  };
};
const nightlyRelease = (version: string, publishedAt: string, assets = 4) => ({
  tag_name: `t3-${version}-${"e".repeat(64)}`,
  draft: false,
  prerelease: true,
  published_at: publishedAt,
  assets: ["manifest.json", "SHA256SUMS", "T3Code-Construct-Setup.exe", "t3code-server-linux-x64.tar.gz"]
    .slice(0, assets)
    .map((name) => ({ name })),
});
const nightlyManifestUrl = (version: string) =>
  `https://github.com/permissionBRICK/construct-t3-builds/releases/download/t3-${version}-${"e".repeat(64)}/manifest.json`;

// The cast keeps this fixture valid across upstream versions: `omittedReleaseCount`
// is required on newer states and unknown on older ones.
const baseState = {
  enabled: false,
  status: "disabled",
  channel: "latest",
  currentVersion: "0.0.38-construct.bb8cb346",
  hostArch: "x64",
  appArch: "x64",
  runningUnderArm64Translation: false,
  availableVersion: null,
  downloadedVersion: null,
  releaseNotes: [],
  omittedReleaseCount: 0,
  downloadPercent: null,
  checkedAt: null,
  message: null,
  errorContext: null,
  canRetry: false,
} as DesktopUpdateState;

describe("ConstructUpdates build identity", () => {
  it("recognises Construct builds by their version suffix", () => {
    assert.isTrue(isConstructManagedBuild("0.0.38-construct.bb8cb346"));
    assert.isTrue(isConstructManagedBuild("0.0.39-nightly.20260901.1-construct.0123abcd"));
    assert.isFalse(isConstructManagedBuild("0.0.38"));
    assert.isFalse(isConstructManagedBuild("1.2.3"));
    assert.isFalse(isConstructManagedBuild("0.0.39-nightly.20260901.1"));
  });

  it("strips the suffix and resolves the channel from the base version", () => {
    assert.equal(constructT3BaseVersion("0.0.38-construct.bb8cb346"), "0.0.38");
    assert.equal(
      constructT3BaseVersion("0.0.39-nightly.20260901.1-construct.0123abcd"),
      "0.0.39-nightly.20260901.1",
    );
    assert.equal(resolveConstructT3Channel("0.0.38"), "latest");
    assert.equal(resolveConstructT3Channel("0.0.39-nightly.20260901.1"), "nightly");
    assert.equal(resolveConstructT3Channel("0.0.30-nightly.20260728"), "nightly");
  });
});

describe("ConstructUpdates markers", () => {
  it("applies the panel's defaults and normalises commits", () => {
    const markers = readConstructMarkers({
      installedCommit: ` ${INSTALLED.toUpperCase()} `,
      provisionedCommit: "not-a-sha",
    });
    assert.equal(markers.repo, "permissionBRICK/The-Construct");
    assert.equal(markers.ref, "main");
    assert.equal(markers.installedCommit, INSTALLED);
    assert.isNull(markers.provisionedCommit);
    assert.isFalse(isConstructProvisionStale(markers));
  });

  it("honours a custom repo/ref and flags a stale provision only when both commits are known", () => {
    const markers = readConstructMarkers({
      constructRepo: "alice/The-Construct",
      constructRef: "feature/x",
      installedCommit: INSTALLED,
      provisionedCommit: PROVISIONED,
    });
    assert.equal(markers.repo, "alice/The-Construct");
    assert.equal(markers.ref, "feature/x");
    assert.isTrue(isConstructProvisionStale(markers));
    assert.isFalse(
      isConstructProvisionStale(
        readConstructMarkers({ installedCommit: INSTALLED, provisionedCommit: INSTALLED }),
      ),
    );
  });

  it("rejects a repo/ref that would not survive a command line", () => {
    const markers = readConstructMarkers({ constructRepo: 'x/y" & calc', constructRef: "a b" });
    assert.equal(markers.repo, "permissionBRICK/The-Construct");
    assert.equal(markers.ref, "main");
  });
});

describe("ConstructUpdates scripts dir discovery", () => {
  it("picks the newest Auto-Install.ps1 up to two levels under The-Construct", () => {
    const fs = installedFs({});
    assert.equal(findConstructScriptsDir(LOCAL_APP_DATA, fs, join), SCRIPTS_DIR);
  });

  it("returns null without LOCALAPPDATA or without any install", () => {
    assert.isNull(findConstructScriptsDir(undefined, makeFs({}), join));
    assert.isNull(findConstructScriptsDir(LOCAL_APP_DATA, makeFs({}), join));
  });
});

describe("ConstructUpdates remote results", () => {
  it("validates the published manifest like the control panel", () => {
    const markers = readConstructMarkers({ installedCommit: INSTALLED });
    assert.equal(constructManifestUrl(markers), MANIFEST_URL);
    assert.deepEqual(constructUpdateFromManifest(published(), markers), { available: true, commit: LATEST });
    for (const installedCommit of [INSTALLED, INSTALLED.slice(0, 7)]) {
      assert.deepEqual(constructUpdateFromManifest(published(INSTALLED), { ...markers, installedCommit }),
        { available: false, commit: INSTALLED });
    }
    for (const size of [1, 1073741824]) {
      assert.isNotNull(constructUpdateFromManifest({ ...published(), sourceSizeBytes: size, payloadSizeBytes: size }, markers));
    }
    for (const invalid of invalidManifests) assert.isNull(constructUpdateFromManifest(invalid, markers));
    for (const override of [{ installedCommit: null }, { installedCommit: "" }, { ref: "dev" }, { repo: "bad/repo/extra" }, { repo: "bad repo/name" }]) {
      assert.isNull(constructManifestUrl({ ...markers, ...override }));
      assert.isNull(constructUpdateFromManifest(published(), { ...markers, ...override }));
    }
  });

  it("follows manifest redirects and sends a User-Agent", async () => {
    const original = globalThis.fetch;
    const calls: RequestInit[] = [];
    globalThis.fetch = async (_url, init) => {
      calls.push(init!);
      return new Response(JSON.stringify(published()), { status: 200 });
    };
    try {
      assert.deepEqual(await fetchConstructJson(MANIFEST_URL), { status: 200, json: published() });
      assert.equal(calls[0]?.redirect, "follow");
      assert.equal(new Headers(calls[0]?.headers).get("User-Agent"), "construct-t3code-desktop");
    } finally {
      globalThis.fetch = original;
    }
  });

  it("compares upstream T3 versions per channel", () => {
    assert.isTrue(isNewerConstructT3Version("0.0.39", "0.0.38", "latest"));
    assert.isFalse(isNewerConstructT3Version("0.0.38", "0.0.38", "latest"));
    assert.isFalse(isNewerConstructT3Version("0.0.37", "0.0.38", "latest"));
    assert.isFalse(isNewerConstructT3Version(null, "0.0.38", "latest"));
    // A nightly on the registry must not flag a stable build, and vice versa.
    assert.isFalse(isNewerConstructT3Version("0.0.39-nightly.20260901.1", "0.0.38", "latest"));
    assert.isFalse(isNewerConstructT3Version("0.0.39", "0.0.39-nightly.20260901.1", "nightly"));
    // Nightlies share a semver core; the date segment decides.
    assert.isTrue(
      isNewerConstructT3Version(
        "0.0.39-nightly.20260902.1",
        "0.0.39-nightly.20260901.1",
        "nightly",
      ),
    );
    assert.isFalse(
      isNewerConstructT3Version(
        "0.0.39-nightly.20260901.1",
        "0.0.39-nightly.20260901.1",
        "nightly",
      ),
    );
  });
});

describe("Construct T3 builds", () => {
  it("reads a published build's Desktop version for its own channel only", () => {
    assert.equal(constructT3BuildFromManifest(t3Build(APP_VERSION), "latest"), APP_VERSION);
    const nightly = "0.0.39-nightly.20260902.1-construct.4567cdef";
    assert.equal(constructT3BuildFromManifest(t3Build(nightly), "nightly"), nightly);
    assert.isNull(constructT3BuildFromManifest(t3Build(nightly), "latest"));
    assert.isNull(constructT3BuildFromManifest(t3Build(APP_VERSION), "nightly"));
    for (const json of [
      null,
      { version: "0.0.38", channel: "stable" },
      { version: "0.0.38", channel: "stable", desktopVersion: "0.0.39-construct.bb8cb346" },
      { version: "0.0.38", channel: "stable", desktopVersion: "0.0.38" },
      { version: "latest", channel: "stable", desktopVersion: "latest-construct.bb8cb346" },
    ]) {
      assert.isNull(constructT3BuildFromManifest({ status: 200, json }, "latest"));
    }
    assert.isNull(constructT3BuildFromManifest({ ...t3Build(APP_VERSION), status: 404 }, "latest"));
    assert.isNull(constructT3BuildFromManifest(null, "latest"));
  });

  it("picks the newest complete nightly release", () => {
    assert.equal(
      selectConstructNightlyManifestUrl([
        nightlyRelease("0.0.39-nightly.20260902.1", "2026-09-02T10:00:00Z"),
        nightlyRelease("0.0.39-nightly.20260901.1", "2026-09-01T10:00:00Z"),
      ]),
      nightlyManifestUrl("0.0.39-nightly.20260902.1"),
    );
    assert.isNull(selectConstructNightlyManifestUrl([]));
    assert.isNull(selectConstructNightlyManifestUrl({ message: "API rate limit exceeded" }));
    assert.isNull(
      selectConstructNightlyManifestUrl([
        { ...nightlyRelease("0.0.39-nightly.20260902.1", "2026-09-02T10:00:00Z"), tag_name: "t3-moving" },
      ]),
    );
  });

  it("updates to a newer release or a rebuild of this one, never to an older one", () => {
    assert.isTrue(isNewerConstructT3Build("0.0.39-construct.0123abcd", APP_VERSION, "latest"));
    assert.isTrue(isNewerConstructT3Build("0.0.38-construct.0123abcd", APP_VERSION, "latest"));
    assert.isFalse(isNewerConstructT3Build(APP_VERSION, APP_VERSION, "latest"));
    assert.isFalse(isNewerConstructT3Build("0.0.37-construct.0123abcd", APP_VERSION, "latest"));
    assert.isFalse(isNewerConstructT3Build(null, APP_VERSION, "latest"));
  });
});

describe("ConstructUpdates action + state derivation", () => {
  it("offers Update Construct first, then a reprovision, then a T3 Code update", () => {
    assert.equal(
      resolveConstructAction({
        scriptsDir: SCRIPTS_DIR,
        constructUpdateAvailable: true,
        provisionStale: true,
        t3UpdateAvailable: true,
      }),
      "update-construct",
    );
    // A stale VM, or a newer Construct T3 build, keeps its proactive offer (pill, toast,
    // About button) for the DEFAULT instance -- the offline / not-yet-paired case the
    // control exists for. Every other linked VM is offered its action on its own row.
    assert.equal(
      resolveConstructAction({
        scriptsDir: SCRIPTS_DIR,
        constructUpdateAvailable: false,
        provisionStale: true,
        t3UpdateAvailable: false,
      }),
      "reprovision",
    );
    assert.equal(
      resolveConstructAction({
        scriptsDir: SCRIPTS_DIR,
        constructUpdateAvailable: false,
        provisionStale: false,
        t3UpdateAvailable: true,
      }),
      "update-t3",
    );
    // A pending reprovision updates T3 Code too, so it is offered instead.
    assert.equal(
      resolveConstructAction({
        scriptsDir: SCRIPTS_DIR,
        constructUpdateAvailable: false,
        provisionStale: true,
        t3UpdateAvailable: true,
      }),
      "reprovision",
    );
    assert.isNull(
      resolveConstructAction({
        scriptsDir: SCRIPTS_DIR,
        constructUpdateAvailable: false,
        provisionStale: false,
        t3UpdateAvailable: false,
      }),
    );
    // Nothing can be launched without the scripts, whatever the checks say.
    assert.isNull(
      resolveConstructAction({
        scriptsDir: null,
        constructUpdateAvailable: true,
        provisionStale: true,
        t3UpdateAvailable: true,
      }),
    );
  });

  it("folds an available action into an `available` state the stock pill understands", () => {
    const info = deriveConstructUpdateInfo({
      companionInstalled: false,
      scriptsDir: SCRIPTS_DIR,
      instances: [],
      target: DEFAULT_CONSTRUCT_VM_TARGET,
      markers: readConstructMarkers({ installedCommit: INSTALLED, provisionedCommit: INSTALLED }),
      manifest: { available: true, commit: LATEST },
      desktopVersion: APP_VERSION,
      t3Version: "0.0.38",
      t3LatestByChannel: { latest: APP_VERSION, nightly: null },
      channel: "latest",
      runningAction: null,
      checkedAt: "2026-09-03T10:00:00.000Z",
      error: null,
    });
    assert.equal(info.action, "update-construct");
    assert.equal(constructAvailableVersionLabel(info), "Construct main");
    const state = applyConstructInfoToState(baseState, info);
    assert.equal(state.status, "available");
    assert.isTrue(state.enabled);
    assert.equal(state.availableVersion, "Construct main");
    assert.isNull(state.message);
    assert.equal(state.construct, info);
  });

  it("publishes per-VM staleness and keeps the default instance's reprovision offer", () => {
    const t3 = deriveConstructUpdateInfo({
      companionInstalled: false,
      scriptsDir: SCRIPTS_DIR,
      instances: [],
      target: DEFAULT_CONSTRUCT_VM_TARGET,
      markers: readConstructMarkers({ installedCommit: INSTALLED, provisionedCommit: INSTALLED }),
      manifest: { available: false, commit: INSTALLED },
      desktopVersion: APP_VERSION,
      t3Version: "0.0.38",
      t3LatestByChannel: { latest: "0.0.39-construct.0123abcd", nightly: null },
      channel: "latest",
      runningAction: null,
      checkedAt: null,
      error: null,
    });
    // A newer Construct T3 build is published per instance AND still offered host-wide for
    // the default instance, as a T3 Code update.
    assert.equal(t3.action, "update-t3");
    assert.isTrue(t3.t3UpdateAvailable);
    assert.equal(t3.t3LatestVersion, "0.0.39");
    assert.equal(constructAvailableVersionLabel(t3), "T3 Code 0.0.39");
    // ...and the label helper still words it for a row that is running one.
    assert.equal(
      constructAvailableVersionLabel({ ...t3, runningAction: "reprovision" }),
      "T3 Code 0.0.39",
    );

    const stale = deriveConstructUpdateInfo({
      companionInstalled: false,
      scriptsDir: SCRIPTS_DIR,
      instances: [],
      target: DEFAULT_CONSTRUCT_VM_TARGET,
      markers: readConstructMarkers({ installedCommit: INSTALLED, provisionedCommit: PROVISIONED }),
      manifest: { available: false, commit: INSTALLED },
      desktopVersion: APP_VERSION,
      t3Version: "0.0.38",
      t3LatestByChannel: { latest: APP_VERSION, nightly: null },
      channel: "latest",
      runningAction: null,
      checkedAt: null,
      error: null,
    });
    assert.equal(stale.action, "reprovision");
    assert.isTrue(stale.provisionStale);
    assert.equal(
      constructAvailableVersionLabel({ ...stale, runningAction: "reprovision" }),
      "Construct main@dc44958",
    );
  });

  it("marks a running script as an indeterminate download and a failed check as an error", () => {
    const running = applyConstructInfoToState(baseState, {
      ...deriveConstructUpdateInfo({
        companionInstalled: false,
        scriptsDir: SCRIPTS_DIR,
        instances: [],
        target: DEFAULT_CONSTRUCT_VM_TARGET,
        markers: readConstructMarkers({
          installedCommit: INSTALLED,
          provisionedCommit: PROVISIONED,
        }),
        manifest: null,
        desktopVersion: APP_VERSION,
        t3Version: "0.0.38",
        t3LatestByChannel: { latest: null, nightly: null },
        channel: "latest",
        runningAction: "reprovision",
        checkedAt: null,
        error: null,
      }),
    });
    assert.equal(running.status, "downloading");
    assert.isNull(running.downloadPercent);

    const failed = applyConstructInfoToState(
      baseState,
      deriveConstructUpdateInfo({
        companionInstalled: false,
        scriptsDir: SCRIPTS_DIR,
        instances: [],
        target: DEFAULT_CONSTRUCT_VM_TARGET,
        markers: readConstructMarkers({ installedCommit: INSTALLED, provisionedCommit: INSTALLED }),
        manifest: null,
        desktopVersion: APP_VERSION,
        t3Version: "0.0.38",
        t3LatestByChannel: { latest: null, nightly: null },
        channel: "latest",
        runningAction: null,
        checkedAt: null,
        error: "Could not check GitHub for Construct updates.",
      }),
    );
    assert.equal(failed.status, "error");
    assert.equal(failed.errorContext, "check");
    assert.equal(failed.message, "Could not check GitHub for Construct updates.");

    const current = applyConstructInfoToState(
      baseState,
      deriveConstructUpdateInfo({
        companionInstalled: false,
        scriptsDir: SCRIPTS_DIR,
        instances: [],
        target: DEFAULT_CONSTRUCT_VM_TARGET,
        markers: readConstructMarkers({ installedCommit: INSTALLED, provisionedCommit: INSTALLED }),
        manifest: { available: false, commit: INSTALLED },
        desktopVersion: APP_VERSION,
        t3Version: "0.0.38",
        t3LatestByChannel: { latest: APP_VERSION, nightly: null },
        channel: "latest",
        runningAction: null,
        checkedAt: null,
        error: null,
      }),
    );
    assert.equal(current.status, "up-to-date");
    assert.isNull(current.availableVersion);
  });
});

describe("checkConstructUpdates", () => {
  it("reads the markers, asks GitHub for both releases, and offers the Construct update first", async () => {
    const { fetchJson, calls } = fetcher({
      [MANIFEST_URL]: { status: 200, json: published() },
      [T3_STABLE_URL]: t3Build("0.0.39-construct.0123abcd"),
    });
    const info = await checkConstructUpdates({
      appVersion: "0.0.38-construct.bb8cb346",
      localAppData: LOCAL_APP_DATA,
      fs: installedFs({ installedCommit: INSTALLED, provisionedCommit: PROVISIONED }),
      fetchJson,
      previous: null,
      runningAction: null,
      now: () => "2026-09-03T10:00:00.000Z",
      joinPath: join,
    });
    assert.deepEqual(calls, [MANIFEST_URL, T3_STABLE_URL]);
    assert.equal(info.scriptsDir, SCRIPTS_DIR);
    assert.equal(info.installedCommit, INSTALLED);
    assert.equal(info.provisionedCommit, PROVISIONED);
    assert.equal(info.latestCommit, LATEST);
    assert.isTrue(info.constructUpdateAvailable);
    assert.isTrue(info.provisionStale);
    assert.equal(info.t3Version, "0.0.38");
    assert.equal(info.desktopVersion, APP_VERSION);
    assert.equal(info.t3LatestVersion, "0.0.39");
    assert.deepEqual(info.t3LatestByChannel, { latest: "0.0.39-construct.0123abcd", nightly: null });
    assert.isTrue(info.t3UpdateAvailable);
    assert.equal(info.action, "update-construct");
    assert.isNull(info.error);
    assert.equal(info.checkedAt, "2026-09-03T10:00:00.000Z");
  });

  it("carries the published commit and offer through a local refresh", async () => {
    const options = {
      appVersion: APP_VERSION, localAppData: LOCAL_APP_DATA,
      fs: installedFs({ installedCommit: INSTALLED, provisionedCommit: INSTALLED }),
      previous: null, runningAction: null, now: () => "now", joinPath: join,
    };
    const { fetchJson } = fetcher({ [MANIFEST_URL]: { status: 200, json: published() },
      [T3_STABLE_URL]: t3Build(APP_VERSION) });
    const previous = await checkConstructUpdates({ ...options, fetchJson });
    const local = await checkConstructUpdates({ ...options, previous });
    assert.equal(local.latestCommit, LATEST);
    assert.isTrue(local.constructUpdateAvailable);
    assert.equal(local.action, "update-construct");
  });

  it("never offers missing, failed or invalid manifests", async () => {
    for (const response of [null, { status: 404, json: null }, { status: 500, json: published() },
      ...invalidManifests.map((json) => ({ status: 200, json }))]) {
      const { fetchJson } = fetcher({ [MANIFEST_URL]: response,
        [T3_STABLE_URL]: t3Build(APP_VERSION) });
      const info = await checkConstructUpdates({
        appVersion: APP_VERSION, localAppData: LOCAL_APP_DATA,
        fs: installedFs({ installedCommit: INSTALLED, provisionedCommit: INSTALLED }),
        fetchJson, previous: null, runningAction: null, now: () => "now", joinPath: join,
      });
      assert.isFalse(info.constructUpdateAvailable);
      assert.isNull(info.latestCommit);
      assert.isNull(info.action);
      assert.equal(info.error, "Could not check GitHub for Construct updates.");
    }
  });

  it("does not fetch or carry over a main release offer for a non-main ref", async () => {
    const { fetchJson, calls } = fetcher({ [MANIFEST_URL]: { status: 200, json: published() },
      [T3_STABLE_URL]: t3Build(APP_VERSION) });
    const options = {
      appVersion: APP_VERSION, localAppData: LOCAL_APP_DATA,
      fs: installedFs({ installedCommit: INSTALLED, provisionedCommit: INSTALLED, constructRef: "dev" }),
      previous: null, runningAction: null, now: () => "now", joinPath: join,
    };
    const info = await checkConstructUpdates({ ...options, fetchJson });
    assert.deepEqual(calls, [T3_STABLE_URL]);
    assert.isFalse(info.constructUpdateAvailable);
    assert.isNull(info.action);
    assert.isNull(info.error);
    const local = await checkConstructUpdates({ ...options,
      previous: { ...info, ref: "main", constructUpdateAvailable: true, latestCommit: LATEST, action: "update-construct" },
    });
    assert.isFalse(local.constructUpdateAvailable);
    assert.isNull(local.latestCommit);
    assert.isNull(local.action);
  });

  it("finds the newest complete nightly build through the releases API", async () => {
    const { fetchJson, calls } = fetcher({
      [MANIFEST_URL]: { status: 200, json: published(INSTALLED) },
      [T3_RELEASES_URL]: {
        status: 200,
        json: [
          nightlyRelease("0.0.39-nightly.20260901.1", "2026-09-01T10:00:00Z"),
          nightlyRelease("0.0.39-nightly.20260902.1", "2026-09-02T10:00:00Z"),
          // Still uploading: not every asset is there yet.
          nightlyRelease("0.0.39-nightly.20260903.1", "2026-09-03T10:00:00Z", 3),
          { ...nightlyRelease("0.0.39-nightly.20260904.1", "2026-09-04T10:00:00Z"), draft: true },
          { ...nightlyRelease("0.0.39", "2026-09-05T10:00:00Z"), prerelease: false },
        ],
      },
      [nightlyManifestUrl("0.0.39-nightly.20260902.1")]: t3Build(
        "0.0.39-nightly.20260902.1-construct.4567cdef",
      ),
    });
    const info = await checkConstructUpdates({
      appVersion: "0.0.39-nightly.20260901.1-construct.0123abcd",
      localAppData: LOCAL_APP_DATA,
      fs: installedFs({ installedCommit: INSTALLED, provisionedCommit: INSTALLED }),
      fetchJson,
      previous: null,
      runningAction: null,
      now: () => "now",
      joinPath: join,
    });
    assert.deepEqual(calls, [
      MANIFEST_URL,
      T3_RELEASES_URL,
      nightlyManifestUrl("0.0.39-nightly.20260902.1"),
    ]);
    assert.isTrue(info.t3UpdateAvailable);
    assert.equal(info.t3LatestVersion, "0.0.39-nightly.20260902.1");
    // The fact is published for the rows, and the default instance's offer stands.
    assert.equal(info.action, "update-t3");
  });

  it("keeps the local stale-provision signal when the network is down", async () => {
    const { fetchJson } = fetcher({});
    const info = await checkConstructUpdates({
      appVersion: "0.0.38-construct.bb8cb346",
      localAppData: LOCAL_APP_DATA,
      fs: installedFs({ installedCommit: INSTALLED, provisionedCommit: PROVISIONED }),
      fetchJson,
      previous: null,
      runningAction: null,
      now: () => "now",
      joinPath: join,
    });
    assert.isFalse(info.constructUpdateAvailable);
    assert.isTrue(info.provisionStale);
    // The local stale signal survives a dead network: the default instance's reprovision
    // is still offered, and the check errors ride along.
    assert.equal(info.action, "reprovision");
    assert.include(info.error ?? "", "Construct updates");
    assert.include(info.error ?? "", "T3 Code builds");
  });

  it("reports a missing Construct install instead of offering anything", async () => {
    const { fetchJson, calls } = fetcher({});
    const info = await checkConstructUpdates({
      appVersion: "0.0.38-construct.bb8cb346",
      localAppData: LOCAL_APP_DATA,
      fs: makeFs({}),
      fetchJson,
      previous: null,
      runningAction: null,
      now: () => "now",
      joinPath: join,
    });
    assert.isNull(info.scriptsDir);
    assert.isNull(info.action);
    assert.include(info.error ?? "", "not installed");
    // No installed commit -> no Construct release lookup; the T3 build lookup still runs.
    assert.deepEqual(calls, [T3_STABLE_URL]);
    assert.equal(applyConstructInfoToState(baseState, info).status, "error");
  });

  it("re-reads the markers locally and carries the remote results over while a script runs", async () => {
    const previous: ConstructUpdateInfo = {
      companionInstalled: false,
      repo: "permissionBRICK/The-Construct",
      ref: "main",
      scriptsDir: SCRIPTS_DIR,
      vmName: "agent-vm",
      vmHost: "agent-vm.mshome.net",
      instances: [],
      installedCommit: INSTALLED,
      provisionedCommit: PROVISIONED,
      latestCommit: INSTALLED,
      constructUpdateAvailable: false,
      provisionStale: true,
      desktopVersion: APP_VERSION,
      t3Version: "0.0.38",
      t3LatestVersion: "0.0.38",
      t3LatestByChannel: { latest: APP_VERSION, nightly: null },
      t3UpdateAvailable: false,
      action: "reprovision",
      runningAction: "reprovision",
      checkedAt: "earlier",
      error: null,
    };
    // The reprovision finished: the provisioner recorded the installed commit.
    const info = await checkConstructUpdates({
      appVersion: "0.0.38-construct.bb8cb346",
      localAppData: LOCAL_APP_DATA,
      fs: installedFs({ installedCommit: INSTALLED, provisionedCommit: INSTALLED }),
      previous,
      runningAction: "reprovision",
      now: () => "now",
      joinPath: join,
    });
    assert.isFalse(info.provisionStale);
    assert.isNull(info.action);
    assert.equal(info.runningAction, "reprovision");
    assert.equal(info.t3LatestVersion, "0.0.38");
    assert.equal(info.latestCommit, INSTALLED);
  });

  it("drops carried-over manifest results once the installed commit changed", async () => {
    const previous: ConstructUpdateInfo = {
      companionInstalled: false,
      repo: "permissionBRICK/The-Construct",
      ref: "main",
      scriptsDir: SCRIPTS_DIR,
      vmName: "agent-vm",
      vmHost: "agent-vm.mshome.net",
      instances: [],
      installedCommit: PROVISIONED,
      provisionedCommit: PROVISIONED,
      latestCommit: LATEST,
      constructUpdateAvailable: true,
      provisionStale: false,
      desktopVersion: APP_VERSION,
      t3Version: "0.0.38",
      t3LatestVersion: "0.0.38",
      t3LatestByChannel: { latest: APP_VERSION, nightly: null },
      t3UpdateAvailable: false,
      action: "update-construct",
      runningAction: "update-construct",
      checkedAt: "earlier",
      error: null,
    };
    // Update-Construct.ps1 finished: installedCommit moved on, so the previous manifest result no
    // longer applies; the VM is now behind the installed Construct instead.
    const info = await checkConstructUpdates({
      appVersion: "0.0.38-construct.bb8cb346",
      localAppData: LOCAL_APP_DATA,
      fs: installedFs({ installedCommit: INSTALLED, provisionedCommit: PROVISIONED }),
      previous,
      runningAction: null,
      now: () => "now",
      joinPath: join,
    });
    assert.isFalse(info.constructUpdateAvailable);
    assert.isNull(info.latestCommit);
    assert.isTrue(info.provisionStale);
    assert.equal(info.action, "reprovision");
  });
});

describe("constructSupportsInstanceName", () => {
  const script = `${SCRIPTS_DIR}\\Update-T3Code.ps1`;
  const withScript = (text: string | null): ConstructFileSystem => ({
    ...installedFs({}),
    readTextFile: (path) => (path === script ? text : null),
  });

  it("is false when the script cannot be read at all", () => {
    assert.isFalse(constructSupportsInstanceName(SCRIPTS_DIR, withScript(null), join));
  });

  it("is false for a script that predates the parameter", () => {
    const older = "param(\n  [string]$VmHost,\n  [string]$HostAlias\n)\n";
    assert.isFalse(constructSupportsInstanceName(SCRIPTS_DIR, withScript(older), join));
  });

  it("is true once the parameter is declared", () => {
    const newer = "param(\n  [string]$VmHost,\n  [string]$InstanceName = \"\"\n)\n";
    assert.isTrue(constructSupportsInstanceName(SCRIPTS_DIR, withScript(newer), join));
  });

  it("ignores a mention in a comment or a doc block", () => {
    const commented =
      "<#\n  .PARAMETER InstanceName\n#>\nparam(\n  # $InstanceName is not declared here\n  [string]$VmHost\n)\n";
    assert.isFalse(constructSupportsInstanceName(SCRIPTS_DIR, withScript(commented), join));
  });
});

describe("planConstructLaunch", () => {
  const info = { scriptsDir: SCRIPTS_DIR, repo: "permissionBRICK/The-Construct", ref: "main" };

  it("runs Update-T3Code.ps1 in a new console through cmd start /wait", () => {
    const result = planConstructLaunch(
      "reprovision",
      info,
      DEFAULT_CONSTRUCT_VM_TARGET,
      "win32",
      installedFs({}),
      join,
    );
    assert.isTrue(result.ok);
    if (!result.ok) return;
    assert.equal(result.plan.command, "cmd.exe");
    assert.equal(result.plan.scriptPath, `${SCRIPTS_DIR}\\Update-T3Code.ps1`);
    assert.deepEqual(result.plan.args, [
      "/d",
      "/s",
      "/c",
      `"start "Construct reprovision" /wait powershell.exe -NoProfile -ExecutionPolicy Bypass -File "${SCRIPTS_DIR}\\Update-T3Code.ps1""`,
    ]);
  });

  it("passes the tracked repo/ref to Update-Construct.ps1", () => {
    const result = planConstructLaunch(
      "update-construct",
      { ...info, repo: "alice/The-Construct", ref: "feature/x" },
      DEFAULT_CONSTRUCT_VM_TARGET,
      "win32",
      installedFs({}),
      join,
    );
    assert.isTrue(result.ok);
    if (!result.ok) return;
    assert.include(result.plan.args[3], `-File "${SCRIPTS_DIR}\\Update-Construct.ps1"`);
    assert.include(result.plan.args[3], '-Repo "alice/The-Construct" -Ref "feature/x"');
    // With a result path the script closes its console by itself (no "Press Enter").
    assert.match(result.plan.env?.CONSTRUCT_UPDATE_RESULT ?? "", /construct-update-\d+\.result$/);
  });

  it("tells an Update-T3Code.ps1 that declares -Mode which update to run", () => {
    const base = installedFs({});
    const withMode: ConstructFileSystem = {
      ...base,
      readTextFile: (path) =>
        path === `${SCRIPTS_DIR}\\Update-T3Code.ps1`
          ? "param(\n  [string]$InstanceName = \"\",\n  [string]$Mode = 'auto'\n)\n"
          : base.readTextFile(path),
    };
    const quick = planConstructLaunch("update-t3", info, DEFAULT_CONSTRUCT_VM_TARGET, "win32", withMode, join);
    assert.isTrue(quick.ok);
    if (quick.ok) {
      assert.equal(quick.plan.action, "update-t3");
      assert.include(quick.plan.args[3], `"start "T3 Code update" /wait`);
      assert.match(quick.plan.args[3] ?? "", /Update-T3Code\.ps1" -Mode quick"$/);
      assert.isUndefined(quick.plan.env);
    }
    const full = planConstructLaunch("reprovision", info, DEFAULT_CONSTRUCT_VM_TARGET, "win32", withMode, join);
    assert.isTrue(full.ok);
    if (full.ok) assert.match(full.plan.args[3] ?? "", /Update-T3Code\.ps1" -Mode reprovision"$/);
    // An older script has no -Mode and always reprovisions; it is given no argument.
    const older = planConstructLaunch("update-t3", info, DEFAULT_CONSTRUCT_VM_TARGET, "win32", base, join);
    assert.isTrue(older.ok);
    if (older.ok) assert.notInclude(older.plan.args[3], "-Mode");
  });

  it("gives the reprovision no result path (the provisioner owns its own pause rules)", () => {
    const result = planConstructLaunch(
      "reprovision",
      info,
      DEFAULT_CONSTRUCT_VM_TARGET,
      "win32",
      installedFs({}),
      join,
    );
    assert.isTrue(result.ok);
    if (!result.ok) return;
    assert.isUndefined(result.plan.env);
  });

  it("refuses off-Windows, missing scripts, and hostile paths", () => {
    assert.isFalse(
      planConstructLaunch(
        "reprovision",
        info,
        DEFAULT_CONSTRUCT_VM_TARGET,
        "darwin",
        installedFs({}),
        join,
      ).ok,
    );
    assert.isFalse(
      planConstructLaunch(
        "reprovision",
        { ...info, scriptsDir: null },
        DEFAULT_CONSTRUCT_VM_TARGET,
        "win32",
        installedFs({}),
        join,
      ).ok,
    );
    const withoutScript = installedFs({});
    const noReprovision: ConstructFileSystem = {
      ...withoutScript,
      fileMtimeMs: (path) =>
        path.endsWith("Update-T3Code.ps1") ? null : withoutScript.fileMtimeMs(path),
    };
    const missing = planConstructLaunch(
      "reprovision",
      info,
      DEFAULT_CONSTRUCT_VM_TARGET,
      "win32",
      noReprovision,
      join,
    );
    assert.isFalse(missing.ok);
    if (!missing.ok) assert.include(missing.error, "Update-T3Code.ps1 was not found");

    const hostileDir = `${LOCAL_APP_DATA}\\The-Construct\\x" & calc "`;
    const hostile = planConstructLaunch(
      "reprovision",
      { ...info, scriptsDir: hostileDir },
      DEFAULT_CONSTRUCT_VM_TARGET,
      "win32",
      { ...withoutScript, fileMtimeMs: () => 1 },
      join,
    );
    assert.isFalse(hostile.ok);
  });
});

describe("ConstructUpdates markers on disk", () => {
  it("strips the UTF-8 BOM Windows PowerShell writes", () => {
    const fs = installedFs({});
    const bomFs: ConstructFileSystem = {
      ...fs,
      readTextFile: (path) =>
        path.endsWith(".construct-settings.json")
          ? "\uFEFF" +
            JSON.stringify({ installedCommit: INSTALLED, provisionedCommit: PROVISIONED })
          : fs.readTextFile(path),
    };
    const markers = readConstructMarkersFromDir(SCRIPTS_DIR, bomFs, join);
    assert.equal(markers.installedCommit, INSTALLED);
    assert.equal(markers.provisionedCommit, PROVISIONED);
  });

  it("treats an unreadable or malformed settings file as unknown markers", () => {
    const fs = installedFs({});
    const broken: ConstructFileSystem = { ...fs, readTextFile: () => "{ not json" };
    assert.isNull(readConstructMarkersFromDir(SCRIPTS_DIR, broken, join).installedCommit);
    const missing: ConstructFileSystem = { ...fs, readTextFile: () => null };
    assert.isNull(readConstructMarkersFromDir(SCRIPTS_DIR, missing, join).installedCommit);
  });

  // ── B12: provisionedCommit is PER VM ──────────────────────────────────────
  // installedCommit / repo / ref describe the INSTALL (one checkout, one answer);
  // provisionedCommit describes ONE VM. The default instance keeps both at the legacy top
  // level of .construct-settings.json, so nothing changes for a single-VM PC; every other
  // instance keeps its own under `The-Construct\instances\<name>.json`.
  const STATE_DIR = `${LOCAL_APP_DATA}\\The-Construct\\instances`;
  const OTHER_PROVISIONED = "0e786a3cccccccccccccccccccccccccccccccc0";

  it("resolves the per-instance state path only for a non-default instance", () => {
    assert.isNull(constructInstanceStatePath(LOCAL_APP_DATA, "agent-vm", join));
    assert.isNull(constructInstanceStatePath(LOCAL_APP_DATA, "", join));
    assert.isNull(constructInstanceStatePath(undefined, "work-vm", join));
    assert.equal(constructInstanceStatePath(LOCAL_APP_DATA, "work-vm", join), `${STATE_DIR}\\work-vm.json`);
  });

  it("holds the name to THE ONE name rule, case included", () => {
    // "Agent-VM" is not a valid instance name at all, so it is refused rather than
    // silently treated as the default — the same call instancestate.js and
    // Test-ConstructDefaultInstanceStore make.
    assert.isNull(constructInstanceStatePath(LOCAL_APP_DATA, "Agent-VM", join));
    assert.isNull(constructInstanceStatePath(LOCAL_APP_DATA, "Work-VM", join));
    assert.isNull(constructInstanceStatePath(LOCAL_APP_DATA, "work_vm", join));
    assert.isNull(constructInstanceStatePath(LOCAL_APP_DATA, "work-", join));
    assert.isNull(constructInstanceStatePath(LOCAL_APP_DATA, "construct-work", join));
    assert.isNull(constructInstanceStatePath(LOCAL_APP_DATA, "a".repeat(64), join));
    assert.isNotNull(constructInstanceStatePath(LOCAL_APP_DATA, "a".repeat(63), join));
  });

  it("refuses a name that would escape the instances directory", () => {
    assert.isNull(constructInstanceStatePath(LOCAL_APP_DATA, "../evil", join));
    assert.isNull(constructInstanceStatePath(LOCAL_APP_DATA, "a\\b", join));
    assert.isNull(constructInstanceStatePath(LOCAL_APP_DATA, "a..b", join));
  });

  it("reads a non-default instance's provisionedCommit from its own file", () => {
    const base = installedFs({ installedCommit: INSTALLED, provisionedCommit: PROVISIONED });
    const withState: ConstructFileSystem = {
      ...base,
      readTextFile: (path) =>
        path === `${STATE_DIR}\\work-vm.json`
          ? JSON.stringify({ version: 1, instance: "work-vm", provisionedCommit: OTHER_PROVISIONED })
          : base.readTextFile(path),
    };
    const markers = readConstructMarkersFromDir(SCRIPTS_DIR, withState, join, {
      localAppData: LOCAL_APP_DATA,
      instanceName: "work-vm",
    });
    assert.equal(markers.installedCommit, INSTALLED, "installedCommit stays install-wide");
    assert.equal(markers.provisionedCommit, OTHER_PROVISIONED);
  });

  it("does NOT let a non-default instance inherit the legacy top-level marker", () => {
    const base = installedFs({ installedCommit: INSTALLED, provisionedCommit: PROVISIONED });
    const markers = readConstructMarkersFromDir(SCRIPTS_DIR, base, join, {
      localAppData: LOCAL_APP_DATA,
      instanceName: "work-vm",
    });
    assert.equal(markers.installedCommit, INSTALLED);
    assert.isNull(markers.provisionedCommit, "an instance with no state file is unknown, not the default VM's");
  });

  it("keeps the default instance on the legacy single file", () => {
    const base = installedFs({ installedCommit: INSTALLED, provisionedCommit: PROVISIONED });
    const markers = readConstructMarkersFromDir(SCRIPTS_DIR, base, join, {
      localAppData: LOCAL_APP_DATA,
      instanceName: "agent-vm",
    });
    assert.equal(markers.provisionedCommit, PROVISIONED);
    // ...and identical to the call with no options at all (an older caller).
    assert.deepEqual(markers, readConstructMarkersFromDir(SCRIPTS_DIR, base, join));
  });

  it("never lets a per-instance file shadow the installed commit", () => {
    const base = installedFs({ installedCommit: INSTALLED, constructRepo: "permissionBRICK/The-Construct", constructRef: "main" });
    const hostile: ConstructFileSystem = {
      ...base,
      readTextFile: (path) =>
        path === `${STATE_DIR}\\work-vm.json`
          ? JSON.stringify({
              installedCommit: OTHER_PROVISIONED,
              constructRepo: "evil/repo",
              constructRef: "evil",
              provisionedCommit: OTHER_PROVISIONED,
            })
          : base.readTextFile(path),
    };
    const markers = readConstructMarkersFromDir(SCRIPTS_DIR, hostile, join, {
      localAppData: LOCAL_APP_DATA,
      instanceName: "work-vm",
    });
    assert.equal(markers.installedCommit, INSTALLED);
    assert.equal(markers.repo, "permissionBRICK/The-Construct");
    assert.equal(markers.ref, "main");
    assert.equal(markers.provisionedCommit, OTHER_PROVISIONED);
  });

  it("judges a non-default target's staleness from its own marker", () => {
    const stale = readConstructMarkers(
      { installedCommit: INSTALLED },
      { provisionedCommit: OTHER_PROVISIONED },
    );
    assert.isTrue(isConstructProvisionStale(stale));
    const fresh = readConstructMarkers({ installedCommit: INSTALLED }, { provisionedCommit: INSTALLED });
    assert.isFalse(isConstructProvisionStale(fresh));
  });
});

describe("ConstructUpdates target VM (instances.json)", () => {
  const registryPath = `${LOCAL_APP_DATA}\\The-Construct\\instances.json`;
  function fsWithRegistry(text: string | null, base = installedFs({})): ConstructFileSystem {
    return {
      ...base,
      readTextFile: (path) => (path === registryPath ? text : base.readTextFile(path)),
    };
  }

  it("is the implicit default without a registry, an empty one, or the plain agent-vm entry", () => {
    assert.deepEqual(
      readConstructVmTargetFromRegistry(LOCAL_APP_DATA, fsWithRegistry(null), join),
      DEFAULT_CONSTRUCT_VM_TARGET,
    );
    assert.deepEqual(
      readConstructVmTargetFromRegistry(LOCAL_APP_DATA, fsWithRegistry("\uFEFF  "), join),
      DEFAULT_CONSTRUCT_VM_TARGET,
    );
    assert.deepEqual(
      readConstructVmTargetFromRegistry(undefined, fsWithRegistry("{}"), join),
      DEFAULT_CONSTRUCT_VM_TARGET,
    );
    const plain = readConstructVmTarget({
      version: 1,
      defaultInstance: "agent-vm",
      instances: {
        "agent-vm": { backend: "hyperv-local", sshHost: "agent-vm.mshome.net", sshPort: 22 },
      },
    });
    assert.isTrue(plain.isDefault);
    assert.isNull(plain.problem);
    assert.deepEqual(constructReprovisionIdentityArgs(plain), []);
  });

  it("derives a non-default default instance like instances.js and passes its identity", () => {
    const target = readConstructVmTarget({
      version: 1,
      defaultInstance: "work",
      instances: {
        "agent-vm": {},
        work: {
          backend: "hyperv-remote",
          sshHost: "203.0.113.7",
          sshPort: "2222",
          scriptsDir: SCRIPTS_DIR,
        },
      },
    });
    assert.isFalse(target.isDefault);
    assert.isNull(target.problem);
    assert.equal(target.name, "work");
    assert.equal(target.vmHost, "203.0.113.7");
    assert.equal(target.hostAlias, "work");
    assert.equal(target.sshPort, 2222);
    assert.equal(target.keyName, "construct_work_ed25519");
    assert.equal(target.scriptsDir, SCRIPTS_DIR);
    assert.deepEqual(constructReprovisionIdentityArgs(target), [
      "-VmHost",
      '"203.0.113.7"',
      "-HostAlias",
      '"work"',
      "-SshPort",
      "2222",
      "-LocalKeyName",
      '"construct_work_ed25519"',
    ]);
    // NAME-ONLY TARGETING (B11, plan §4.12): once the installed Update-T3Code.ps1
    // declares -InstanceName it resolves all four out of the same registry this module
    // parsed, so one argument replaces them.
    assert.deepEqual(constructReprovisionIdentityArgs(target, true), ["-InstanceName", '"work"']);
    // The implicit default VM still forwards NOTHING, either way — that is the
    // zero-change path, and an older provisioner keeps working on it.
    assert.deepEqual(constructReprovisionIdentityArgs(DEFAULT_CONSTRUCT_VM_TARGET, true), []);
    // A local instance with its canonical identity (derived when absent) is accepted.
    const local = readConstructVmTarget({
      version: 1,
      defaultInstance: "lab",
      instances: { lab: {} },
    });
    assert.isNull(local.problem);
    assert.equal(local.vmHost, "lab.mshome.net");
    assert.equal(local.hostAlias, "lab");
    assert.isFalse(local.isDefault);
    // A default instance with an explicit but default-equal identity still counts as default.
    const explicit = readConstructVmTarget({
      version: 1,
      instances: {
        "agent-vm": {
          sshHost: "agent-vm.mshome.net",
          hostAlias: "agent-vm",
          keyName: "agent_vm_ed25519",
          sshPort: 22,
        },
      },
    });
    assert.isTrue(explicit.isDefault);
    assert.isNull(explicit.problem);
  });

  it("refuses what the panel's registry rules refuse, naming the reason", () => {
    const problemOf = (doc: unknown) => readConstructVmTarget(doc).problem ?? "";
    // The panel resolves a missing default entry to agent-vm; only the implicit default
    // may be acted on silently.
    assert.equal(readConstructVmTarget({ version: 1, defaultInstance: "agent-vm" }).problem, null);
    assert.include(
      problemOf({ version: 1, defaultInstance: "lab", instances: {} }),
      "no such entry",
    );
    assert.include(
      problemOf({ defaultInstance: "construct-lab", instances: { "construct-lab": {} } }),
      "invalid default instance",
    );
    // Local Hyper-V instances must carry their canonical identity.
    assert.include(
      problemOf({ defaultInstance: "lab", instances: { lab: { sshHost: "other.example" } } }),
      "local Hyper-V instance",
    );
    assert.include(
      problemOf({ defaultInstance: "lab", instances: { lab: { sshPort: 2200 } } }),
      "sshPort 2200",
    );
    assert.include(
      problemOf({ defaultInstance: "agent-vm", instances: { "agent-vm": { hostAlias: "vm" } } }),
      "hostAlias",
    );
    // Remote instances must state their endpoint and keep vmName == name.
    assert.include(
      problemOf({ defaultInstance: "work", instances: { work: { backend: "hyperv-remote" } } }),
      "without an sshHost",
    );
    assert.include(
      problemOf({
        defaultInstance: "work",
        instances: { work: { backend: "hyperv-remote", sshHost: "203.0.113.7", vmName: "Other" } },
      }),
      "vmName",
    );
    assert.include(
      problemOf({ defaultInstance: "work", instances: { work: { backend: "vmware" } } }),
      "unknown backend",
    );
    // Format rules.
    assert.include(
      problemOf({
        defaultInstance: "work",
        instances: { work: { backend: "hyperv-remote", sshHost: 'x" & calc' } },
      }),
      "unusable sshHost",
    );
    assert.include(
      problemOf({
        defaultInstance: "work",
        instances: { work: { backend: "hyperv-remote", sshHost: "203.0.113.7", hostAlias: "a b" } },
      }),
      "unusable hostAlias",
    );
    assert.include(
      problemOf({
        defaultInstance: "work",
        instances: { work: { backend: "hyperv-remote", sshHost: "203.0.113.7", keyName: "../x" } },
      }),
      "unusable keyName",
    );
    assert.include(
      problemOf({
        defaultInstance: "work",
        instances: { work: { backend: "hyperv-remote", sshHost: "203.0.113.7", keyName: "CON.key" } },
      }),
      "unusable keyName",
    );
    // Collisions with another entry make the registry ambiguous.
    assert.include(
      problemOf({
        defaultInstance: "work",
        instances: {
          work: { backend: "hyperv-remote", sshHost: "203.0.113.7" },
          other: { backend: "hyperv-remote", sshHost: "203.0.113.7" },
        },
      }),
      "share the endpoint",
    );
    assert.include(
      problemOf({
        defaultInstance: "work",
        instances: {
          work: { backend: "hyperv-remote", sshHost: "203.0.113.7" },
          other: { backend: "hyperv-remote", sshHost: "203.0.113.8", hostAlias: "WORK" },
        },
      }),
      "share the ssh alias",
    );
    // Typed-field and backend rules (instances.js badString / backendProblems).
    assert.include(
      problemOf({ defaultInstance: "work", instances: { work: { backend: 42 } } }),
      '"backend"',
    );
    assert.include(
      problemOf({ defaultInstance: "work", instances: { work: { backend: "" } } }),
      '"backend"',
    );
    assert.include(
      problemOf({
        defaultInstance: "work",
        instances: { work: { backend: "Hyperv-Remote", sshHost: "203.0.113.7" } },
      }),
      "not spelled",
    );
    assert.include(
      problemOf({ defaultInstance: "work", instances: { work: { sshHost: 7 } } }),
      '"sshHost" that is not a string',
    );
    assert.include(
      problemOf({ defaultInstance: "work", instances: { work: { scriptsDir: false } } }),
      '"scriptsDir"',
    );
    // Host rule parity: no zone ids, brackets or trailing dots; strict IPv4-mapped tails.
    for (const host of [
      "fe80::1%eth0",
      "[::1]",
      "host.example.",
      "::ffff:1.2.3.04",
      "1::2::3",
      "-bad.example",
    ]) {
      assert.include(
        problemOf({
          defaultInstance: "work",
          instances: { work: { backend: "hyperv-remote", sshHost: host } },
        }),
        "unusable sshHost",
        host,
      );
    }
    for (const host of ["203.0.113.7", "vm.corp.example", "2001:db8::7", "::ffff:203.0.113.7"]) {
      assert.isNull(
        readConstructVmTarget({
          defaultInstance: "work",
          instances: { work: { backend: "hyperv-remote", sshHost: host } },
        }).problem,
        host,
      );
    }
    // Alias tokens must not contain "..", key names must not be Windows device stems.
    assert.include(
      problemOf({
        defaultInstance: "work",
        instances: { work: { backend: "hyperv-remote", sshHost: "203.0.113.7", hostAlias: "a..b" } },
      }),
      "unusable hostAlias",
    );
    // An unusable sshPort is silently the default, as in the panel.
    assert.equal(
      readConstructVmTarget({
        defaultInstance: "work",
        instances: { work: { backend: "hyperv-remote", sshHost: "203.0.113.7", sshPort: "70000" } },
      }).sshPort,
      22,
    );
    // A rejected sibling is skipped, as in the panel: it neither collides nor blocks.
    assert.isNull(
      readConstructVmTarget({
        defaultInstance: "work",
        instances: {
          work: { backend: "hyperv-remote", sshHost: "203.0.113.7" },
          broken: { backend: 42, sshHost: "203.0.113.7" },
          alias: {
            backend: "hyperv-remote",
            sshHost: "203.0.113.9",
            hostAlias: "work",
            keyName: "CON",
          },
        },
      }).problem,
    );
    // A backend this build does not know is kept for collision detection, like the panel
    // keeps it — it only cannot be the reprovision target itself.
    assert.include(
      problemOf({
        defaultInstance: "work",
        instances: {
          work: { backend: "hyperv-remote", sshHost: "203.0.113.7" },
          legacy: { backend: "proxmox", sshHost: "203.0.113.7" },
        },
      }),
      "share the endpoint",
    );
    assert.include(
      problemOf({
        defaultInstance: "legacy",
        instances: { legacy: { backend: "proxmox", sshHost: "203.0.113.7" } },
      }),
      "unknown backend",
    );
    // IPv6 endpoints pass the same host rule the panel applies.
    assert.isNull(
      readConstructVmTarget({
        defaultInstance: "work",
        instances: { work: { backend: "hyperv-remote", sshHost: "2001:db8::7" } },
      }).problem,
    );
  });

  it("falls back to the default VM and says why when the registry is unusable", () => {
    const badJson = readConstructVmTargetFromRegistry(
      LOCAL_APP_DATA,
      fsWithRegistry("{ nope"),
      join,
    );
    assert.isTrue(badJson.isDefault);
    assert.include(badJson.problem ?? "", "not valid JSON");
    assert.include(readConstructVmTarget([]).problem ?? "", "not a JSON object");
    assert.include(readConstructVmTarget({ version: 2 }).problem ?? "", "version 2");
    assert.include(
      readConstructVmTarget({ defaultInstance: "Bad Name" }).problem ?? "",
      "invalid default instance",
    );
  });

  it("routes the check through the pinned scripts dir and refuses to reprovision an ambiguous target", async () => {
    const pinned = `${LOCAL_APP_DATA}\\Checkouts\\construct`;
    const base = installedFs({ installedCommit: INSTALLED, provisionedCommit: INSTALLED });
    const files: Record<string, string> = {
      [`${pinned}\\.construct-settings.json`]: JSON.stringify({
        installedCommit: PROVISIONED,
        provisionedCommit: PROVISIONED,
      }),
      [registryPath]: JSON.stringify({
        version: 1,
        defaultInstance: "work",
        instances: { work: { scriptsDir: pinned } },
      }),
    };
    const fs: ConstructFileSystem = {
      listDirectories: base.listDirectories,
      fileMtimeMs: (path) =>
        path === `${pinned}\\Auto-Install.ps1` || path === `${pinned}\\Update-T3Code.ps1`
          ? 5
          : base.fileMtimeMs(path),
      readTextFile: (path) => files[path] ?? base.readTextFile(path),
    };
    const { fetchJson } = fetcher({
      [MANIFEST_URL]: { status: 200, json: published(PROVISIONED) },
      [T3_STABLE_URL]: t3Build(APP_VERSION),
    });
    const info = await checkConstructUpdates({
      appVersion: "0.0.38-construct.bb8cb346",
      localAppData: LOCAL_APP_DATA,
      fs,
      fetchJson,
      previous: null,
      runningAction: null,
      now: () => "now",
      joinPath: join,
    });
    assert.equal(info.scriptsDir, pinned);
    assert.equal(info.installedCommit, PROVISIONED);
    assert.equal(info.vmName, "work");
    assert.equal(info.vmHost, "work.mshome.net");
    assert.isNull(info.error);

    const target = readConstructVmTargetFromRegistry(LOCAL_APP_DATA, fs, join);
    const plan = planConstructLaunch("reprovision", { ...info }, target, "win32", fs, join);
    assert.isTrue(plan.ok);
    if (plan.ok) {
      assert.include(
        plan.plan.args[3],
        `-File "${pinned}\\Update-T3Code.ps1" -VmHost "work.mshome.net" -HostAlias "work" -SshPort 22 -LocalKeyName "construct_work_ed25519"`,
      );
    }
    // ...and with a name-capable Update-T3Code.ps1 the same launch carries ONE argument.
    const nameCapable: ConstructFileSystem = {
      ...fs,
      readTextFile: (path) =>
        path === `${pinned}\\Update-T3Code.ps1`
          ? 'param(\n  [string]$VmHost,\n  [string]$InstanceName = ""\n)\n'
          : fs.readTextFile(path),
    };
    const named = planConstructLaunch("reprovision", { ...info }, target, "win32", nameCapable, join);
    assert.isTrue(named.ok);
    if (named.ok) {
      assert.include(named.plan.args[3], `-File "${pinned}\\Update-T3Code.ps1" -InstanceName "work"`);
      assert.notInclude(named.plan.args[3], "-VmHost");
    }
    // An unusable registry is surfaced by the check and blocks the reprovision launch.
    const ambiguous = {
      ...DEFAULT_CONSTRUCT_VM_TARGET,
      problem: "instances.json is not valid JSON; using the default VM.",
    };
    const refused = planConstructLaunch(
      "reprovision",
      { ...info, scriptsDir: SCRIPTS_DIR },
      ambiguous,
      "win32",
      installedFs({}),
      join,
    );
    assert.isFalse(refused.ok);
    if (!refused.ok) assert.include(refused.error, "instances.json");
    // Update-Construct.ps1 only touches this PC, so the registry does not gate it.
    const update = planConstructLaunch(
      "update-construct",
      { ...info, scriptsDir: SCRIPTS_DIR },
      ambiguous,
      "win32",
      installedFs({}),
      join,
    );
    assert.isTrue(update.ok);
  });
});

// ── B14: every instance this PC manages ──────────────────────────────────────

const MULTI_REGISTRY = {
  version: 1,
  defaultInstance: "agent-vm",
  instances: {
    "agent-vm": {},
    "work-vm": { backend: "hyperv-local" },
    "far-vm": {
      backend: "hyperv-remote",
      vmName: "far-vm",
      sshHost: "buildbox.example.local",
      publicHost: "far-vm.vpn.example.local",
      service: { url: "https://buildbox.example.local:7462" },
    },
  },
};

describe("readConstructInstances", () => {
  it("reads every accepted entry, sorted, with the default marked", () => {
    const view = readConstructInstances(MULTI_REGISTRY);
    assert.isNull(view.problem);
    assert.deepEqual(
      view.instances.map((i) => i.name),
      ["agent-vm", "far-vm", "work-vm"],
    );
    assert.equal(view.defaultName, "agent-vm");
    assert.isTrue(view.instances.find((i) => i.name === "agent-vm")!.isDefault);
    assert.isFalse(view.instances.find((i) => i.name === "work-vm")!.isDefault);
    assert.equal(view.instances.find((i) => i.name === "work-vm")!.vmHost, "work-vm.mshome.net");
    assert.equal(
      view.instances.find((i) => i.name === "far-vm")!.publicHost,
      "far-vm.vpn.example.local",
    );
    // A LOCAL entry never carries a publicHost, whatever the file says.
    assert.isNull(view.instances.find((i) => i.name === "work-vm")!.publicHost);
  });

  it("synthesizes agent-vm — an absent registry IS that one instance", () => {
    for (const view of [
      readConstructInstances(null),
      readConstructInstances({ version: 1, instances: {} }),
      readConstructInstancesFromRegistry(LOCAL_APP_DATA, makeFs({ files: {} }), join),
      readConstructInstancesFromRegistry(undefined, makeFs({ files: {} }), join),
    ]) {
      assert.deepEqual(
        view.instances.map((i) => i.name),
        ["agent-vm"],
      );
      assert.isTrue(view.instances[0]!.isDefault);
      assert.equal(view.instances[0]!.vmHost, "agent-vm.mshome.net");
      assert.isNull(view.problem);
    }
  });

  it("keeps the implicit default beside the named instances", () => {
    const view = readConstructInstances({ version: 1, instances: { "work-vm": {} } });
    assert.deepEqual(
      view.instances.map((i) => i.name),
      ["agent-vm", "work-vm"],
    );
  });

  it("the TARGET reader honours the removal too, and picks the same survivor", () => {
    // Both registry readers move the default to the alphabetically first survivor when
    // it was removed; the target reader must agree, or the host-wide scripts would be
    // aimed at the very VM the removal took away.
    const target = readConstructVmTarget({
      version: 1,
      defaultInstance: "agent-vm",
      instances: { "agent-vm": null, "work-vm": { backend: "hyperv-local" } },
    });
    assert.isNull(target.problem);
    assert.equal(target.name, "work-vm");
    assert.equal(target.vmHost, "work-vm.mshome.net");
    assert.isFalse(target.isDefault);
    // Nothing left at all is a problem, not a silent fallback to the removed VM.
    const empty = readConstructVmTarget({
      version: 1,
      defaultInstance: "agent-vm",
      instances: { "agent-vm": null },
    });
    assert.include(empty.problem ?? "", "removed");
  });

  it("normalizes a default that is not there to the same survivor as the other readers", () => {
    const view = readConstructInstances({
      version: 1,
      defaultInstance: "agent-vm",
      instances: { "agent-vm": null, "work-vm": { backend: "hyperv-local" }, "zz-vm": {} },
    });
    assert.equal(view.defaultName, "work-vm");
    assert.isTrue(view.instances.find((i) => i.name === "work-vm")!.isDefault);
    assert.equal(
      readConstructVmTarget({
        version: 1,
        defaultInstance: "agent-vm",
        instances: { "agent-vm": null, "work-vm": { backend: "hyperv-local" }, "zz-vm": {} },
      }).name,
      "work-vm",
    );
  });

  it("gives the legacy mirror to agent-vm, never to whichever VM is default now", () => {
    // .construct-settings.json is the DEFAULT STORE, fixed to `agent-vm` BY NAME (B12).
    // Making another VM the registry default must not hand it agent-vm's state.
    const rows = collectConstructInstances(
      readConstructInstances({
        version: 1,
        defaultInstance: "work-vm",
        instances: { "agent-vm": {}, "work-vm": { backend: "hyperv-local" } },
      }),
      LOCAL_APP_DATA,
      makeFs({
        files: {
          [`${SCRIPTS_DIR}\\.construct-settings.json`]: {
            mtime: 1,
            text: JSON.stringify({ provisionedCommit: PROVISIONED, t3codeChannel: "nightly" }),
          },
        },
      }),
      SCRIPTS_DIR,
      join,
    );
    const agent = rows.find((r) => r.name === "agent-vm")!;
    const work = rows.find((r) => r.name === "work-vm")!;
    assert.equal(agent.provisionedCommit, PROVISIONED);
    assert.equal(agent.channel, "nightly");
    assert.isFalse(agent.isDefault);
    assert.isNull(work.provisionedCommit);
    assert.isNull(work.channel);
    assert.isTrue(work.isDefault);
  });

  it("honours an explicit removal of the synthesized default", () => {
    // "Remove instance" writes `null` for a row a reader would otherwise invent back
    // (extension/src/instances.js parseRegistry, lib/AgentVm.Instances.ps1). Without
    // this the Providers page would keep offering a VM whose client state was deleted.
    const view = readConstructInstances({
      version: 1,
      defaultInstance: "work-vm",
      instances: { "work-vm": { backend: "hyperv-local" }, "agent-vm": null },
    });
    assert.deepEqual(
      view.instances.map((i) => i.name),
      ["work-vm"],
    );
    assert.isNull(view.problem);
  });

  it("skips a rejected entry instead of guessing, and keeps the rest", () => {
    const view = readConstructInstances({
      version: 1,
      instances: {
        "work-vm": { backend: "hyperv-local", sshHost: "somewhere.else" }, // not canonical
        "good-vm": { backend: "hyperv-local" },
      },
    });
    assert.deepEqual(
      view.instances.map((i) => i.name),
      ["agent-vm", "good-vm"],
    );
  });

  it("ignores a document of another schema version whole, and says why", () => {
    const view = readConstructInstances({ version: 2, instances: { "work-vm": {} } });
    assert.deepEqual(
      view.instances.map((i) => i.name),
      ["agent-vm"],
    );
    assert.include(view.problem ?? "", "version 2");
  });

  it("reads the file when there is one", () => {
    const path = `${LOCAL_APP_DATA}\\The-Construct\\instances.json`;
    const fs = makeFs({ files: { [path]: { mtime: 1, text: JSON.stringify(MULTI_REGISTRY) } } });
    assert.lengthOf(readConstructInstancesFromRegistry(LOCAL_APP_DATA, fs, join).instances, 3);
  });
});

describe("readConstructInstanceState", () => {
  const statePath = `${LOCAL_APP_DATA}\\The-Construct\\instances\\work-vm.json`;
  const settingsPath = `${SCRIPTS_DIR}\\.construct-settings.json`;

  it("reads a NAMED instance's own state file", () => {
    const fs = makeFs({
      files: {
        [statePath]: {
          mtime: 1,
          text: JSON.stringify({
            provisionedCommit: PROVISIONED,
            t3codeChannel: "nightly",
            t3Port: 5178,
          }),
        },
      },
    });
    const state = readConstructInstanceState(LOCAL_APP_DATA, "work-vm", SCRIPTS_DIR, fs, join);
    assert.equal(state.provisionedCommit, PROVISIONED);
    assert.equal(state.channel, "nightly");
    assert.equal(state.t3Port, 5178);
  });

  it("reads the DEFAULT instance from the legacy top level, where B12 keeps it", () => {
    const fs = makeFs({
      files: {
        [settingsPath]: {
          mtime: 1,
          text: JSON.stringify({
            installedCommit: INSTALLED,
            provisionedCommit: PROVISIONED,
            t3codeChannel: "stable",
            t3Port: 5177,
          }),
        },
      },
    });
    const state = readConstructInstanceState(LOCAL_APP_DATA, "agent-vm", SCRIPTS_DIR, fs, join);
    assert.equal(state.provisionedCommit, PROVISIONED);
    assert.equal(state.channel, "latest");
    assert.equal(state.t3Port, 5177);
    assert.equal(state.installedCommit, INSTALLED);
  });

  it("maps the VM's channel spelling to the npm dist-tag", () => {
    const withChannel = (value: unknown) =>
      readConstructInstanceState(
        LOCAL_APP_DATA,
        "work-vm",
        SCRIPTS_DIR,
        makeFs({ files: { [statePath]: { mtime: 1, text: JSON.stringify({ t3codeChannel: value }) } } }),
        join,
      ).channel;
    assert.equal(withChannel("stable"), "latest");
    assert.equal(withChannel("nightly"), "nightly");
    assert.isNull(withChannel("something-else"));
    assert.isNull(withChannel(7));
  });

  it("answers empty for a missing file, a bad commit and an invalid name", () => {
    const fs = makeFs({
      files: { [statePath]: { mtime: 1, text: JSON.stringify({ provisionedCommit: "nope" }) } },
    });
    assert.isNull(readConstructInstanceState(LOCAL_APP_DATA, "work-vm", SCRIPTS_DIR, fs, join).provisionedCommit);
    assert.isNull(readConstructInstanceState(LOCAL_APP_DATA, "other-vm", SCRIPTS_DIR, fs, join).provisionedCommit);
    // An unusable name has no state FILE, so it falls back to the settings file — which
    // is empty here. It never reads a path built from that name.
    assert.isNull(readConstructInstanceState(LOCAL_APP_DATA, "../evil", SCRIPTS_DIR, fs, join).provisionedCommit);
    assert.isNull(readConstructInstanceState(undefined, "work-vm", SCRIPTS_DIR, fs, join).provisionedCommit);
    assert.isNull(readConstructInstanceState(LOCAL_APP_DATA, "work-vm", null, fs, join).provisionedCommit);
  });
});

describe("collectConstructInstances", () => {
  const statePath = (name: string) =>
    `${LOCAL_APP_DATA}\\The-Construct\\instances\\${name}.json`;
  const settingsPath = `${SCRIPTS_DIR}\\.construct-settings.json`;

  it("gives every instance its OWN commit, channel and T3 port", () => {
    const fs = makeFs({
      files: {
        // The DEFAULT instance's VM-scoped half: the legacy top level (B12).
        [settingsPath]: {
          mtime: 1,
          text: JSON.stringify({
            installedCommit: INSTALLED,
            provisionedCommit: INSTALLED,
            t3codeChannel: "stable",
            t3Port: 5178,
          }),
        },
        [statePath("work-vm")]: {
          mtime: 1,
          text: JSON.stringify({
            provisionedCommit: PROVISIONED,
            t3codeChannel: "nightly",
            t3Port: 23011,
          }),
        },
      },
    });
    const rows = collectConstructInstances(
      readConstructInstances(MULTI_REGISTRY),
      LOCAL_APP_DATA,
      fs,
      SCRIPTS_DIR,
      join,
    );
    const byName = Object.fromEntries(rows.map((r) => [r.name, r]));
    assert.equal(byName["work-vm"]!.provisionedCommit, PROVISIONED);
    assert.equal(byName["work-vm"]!.channel, "nightly");
    assert.equal(byName["work-vm"]!.t3Port, 23011);
    assert.equal(byName["agent-vm"]!.provisionedCommit, INSTALLED);
    assert.equal(byName["agent-vm"]!.channel, "latest");
    assert.equal(byName["agent-vm"]!.t3Port, 5178);
    assert.isTrue(byName["agent-vm"]!.isDefault);
    // A non-default instance with no state file says "unknown" rather than borrowing it.
    assert.isNull(byName["far-vm"]!.provisionedCommit);
    assert.isNull(byName["far-vm"]!.t3Port);
    assert.equal(byName["far-vm"]!.publicHost, "far-vm.vpn.example.local");
  });
});

describe("planConstructInstanceLaunch", () => {
  const view = readConstructInstances(MULTI_REGISTRY);
  const scriptsFs = (nameCapable: boolean): ConstructFileSystem => {
    const base = installedFs({});
    return {
      ...base,
      readTextFile: (path) =>
        path === `${SCRIPTS_DIR}\\Update-T3Code.ps1`
          ? nameCapable
            ? 'param(\n  [string]$VmHost,\n  [string]$InstanceName = ""\n)\n'
            : "param(\n  [string]$VmHost\n)\n"
          : base.readTextFile(path),
    };
  };
  const info = { scriptsDir: SCRIPTS_DIR, repo: "permissionBRICK/The-Construct", ref: "main" };

  it("targets the named instance", () => {
    const plan = planConstructInstanceLaunch(
      "reprovision",
      "work-vm",
      view,
      info,
      "win32",
      scriptsFs(true),
      join,
    );
    assert.isTrue(plan.ok);
    if (plan.ok) assert.include(plan.plan.args[3], '-InstanceName "work-vm"');
  });

  it("falls back to the four identity arguments on an older Update-T3Code.ps1", () => {
    const plan = planConstructInstanceLaunch(
      "reprovision",
      "work-vm",
      view,
      info,
      "win32",
      scriptsFs(false),
      join,
    );
    assert.isTrue(plan.ok);
    if (plan.ok) {
      assert.include(plan.plan.args[3], '-VmHost "work-vm.mshome.net"');
      assert.include(plan.plan.args[3], '-LocalKeyName "construct_work-vm_ed25519"');
    }
  });

  it("names even the DEFAULT instance, so a row can never mean 'whichever is default'", () => {
    const plan = planConstructInstanceLaunch(
      "reprovision",
      "agent-vm",
      view,
      info,
      "win32",
      scriptsFs(true),
      join,
    );
    assert.isTrue(plan.ok);
    if (plan.ok) assert.include(plan.plan.args[3], '-InstanceName "agent-vm"');
  });

  it("updates T3 Code on the named instance when asked to", () => {
    const base = scriptsFs(true);
    const withMode: ConstructFileSystem = {
      ...base,
      readTextFile: (path) =>
        path === `${SCRIPTS_DIR}\\Update-T3Code.ps1`
          ? 'param(\n  [string]$InstanceName = "",\n  [string]$Mode = "auto"\n)\n'
          : base.readTextFile(path),
    };
    const plan = planConstructInstanceLaunch("update-t3", "work-vm", view, info, "win32", withMode, join);
    assert.isTrue(plan.ok);
    if (plan.ok) {
      assert.equal(plan.plan.action, "update-t3");
      assert.include(plan.plan.args[3], '-InstanceName "work-vm" -Mode quick');
    }
  });

  it("updates several instances one after another in one console, each in its own PowerShell", () => {
    const base = scriptsFs(true);
    const withMode: ConstructFileSystem = {
      ...base,
      readTextFile: (path) =>
        path === `${SCRIPTS_DIR}\\Update-T3Code.ps1`
          ? 'param(\n  [string]$InstanceName = "",\n  [string]$Mode = "auto"\n)\n'
          : base.readTextFile(path),
    };
    const names = ["work-vm", "agent-vm", "work-vm"];
    const plan = planConstructInstanceLaunch("update-t3", names, view, info, "win32", withMode, join);
    assert.isTrue(plan.ok);
    if (!plan.ok) return;
    const run = (name: string) =>
      `& powershell.exe -NoProfile -ExecutionPolicy Bypass -File '${SCRIPTS_DIR}\\Update-T3Code.ps1' -InstanceName '${name}' -Mode quick; ` +
      "if ($LASTEXITCODE -ne 0 -and $code -ne 1) { $code = $LASTEXITCODE }";
    assert.equal(
      plan.plan.args[3],
      `"start "T3 Code update" /wait powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "$code = 0; ${run("work-vm")}; ${run("agent-vm")}; exit $code""`,
    );
    assert.equal(plan.plan.action, "update-t3");
    // One name in a list is the ordinary single launch.
    const single = planConstructInstanceLaunch("update-t3", ["work-vm"], view, info, "win32", withMode, join);
    const named = planConstructInstanceLaunch("update-t3", "work-vm", view, info, "win32", withMode, join);
    assert.deepEqual(single, named);
  });

  it("refuses the whole list when one name is not an instance, and an empty list", () => {
    const plan = planConstructInstanceLaunch("update-t3", ["work-vm", "nope"], view, info, "win32", scriptsFs(true), join);
    assert.isFalse(plan.ok);
    if (!plan.ok) assert.include(plan.error, '"nope" is not a Construct instance');
    assert.isFalse(planConstructInstanceLaunch("update-t3", [], view, info, "win32", scriptsFs(true), join).ok);
  });

  it("refuses a name the registry does not hold", () => {
    const plan = planConstructInstanceLaunch(
      "reprovision",
      "nope",
      view,
      info,
      "win32",
      scriptsFs(true),
      join,
    );
    assert.isFalse(plan.ok);
    if (!plan.ok) assert.include(plan.error, "not a Construct instance");
  });

  it("refuses when the registry itself was unusable", () => {
    const broken = readConstructInstances({ version: 9 });
    const plan = planConstructInstanceLaunch(
      "reprovision",
      "agent-vm",
      broken,
      info,
      "win32",
      scriptsFs(true),
      join,
    );
    assert.isFalse(plan.ok);
    if (!plan.ok) assert.include(plan.error, "instances.json");
  });
});

describe("the default instance's legacy mirror", () => {
  it("readConstructMarkers maps the saved channel to the npm dist-tag", () => {
    assert.equal(readConstructMarkers({ t3codeChannel: "nightly" }).channel, "nightly");
    assert.equal(readConstructMarkers({ t3codeChannel: "stable" }).channel, "latest");
    assert.isNull(readConstructMarkers({ t3codeChannel: "sideways" }).channel);
    assert.isNull(readConstructMarkers({}).channel);
  });

  it("a no-registry install still reports the default VM's own channel and commit", () => {
    // The single-VM path: no instances.json, no per-instance state file — everything the
    // row needs is at the legacy top level of .construct-settings.json.
    const settings = (channel: string) =>
      makeFs({
        files: {
          [`${SCRIPTS_DIR}\\.construct-settings.json`]: {
            mtime: 1,
            text: JSON.stringify({ provisionedCommit: PROVISIONED, t3codeChannel: channel }),
          },
        },
      });
    const rows = collectConstructInstances(
      readConstructInstances(null),
      LOCAL_APP_DATA,
      settings("nightly"),
      SCRIPTS_DIR,
      join,
    );
    assert.lengthOf(rows, 1);
    assert.equal(rows[0]!.name, "agent-vm");
    assert.isTrue(rows[0]!.isDefault);
    assert.equal(rows[0]!.provisionedCommit, PROVISIONED);
    assert.equal(rows[0]!.channel, "nightly");
    // ...and on the stable channel, which is the zero-change default.
    assert.equal(
      collectConstructInstances(
        readConstructInstances(null),
        LOCAL_APP_DATA,
        settings("stable"),
        SCRIPTS_DIR,
        join,
      )[0]!.channel,
      "latest",
    );
  });

  it("a NON-default instance never borrows the default store", () => {
    const rows = collectConstructInstances(
      readConstructInstances(MULTI_REGISTRY),
      LOCAL_APP_DATA,
      makeFs({
        files: {
          [`${SCRIPTS_DIR}\\.construct-settings.json`]: {
            mtime: 1,
            text: JSON.stringify({ provisionedCommit: PROVISIONED, t3codeChannel: "nightly" }),
          },
        },
      }),
      SCRIPTS_DIR,
      join,
    );
    const work = rows.find((r) => r.name === "work-vm")!;
    assert.isNull(work.provisionedCommit);
    assert.isNull(work.channel);
  });
});

// ── Auto-link (plan §4.12 "T3 Desktop topology") ──────────────────────────────

describe("readConstructT3Link", () => {
  it("reads a marker field by field", () => {
    assert.deepEqual(
      readConstructT3Link({ status: "linked", at: "2026-09-05T10:00:00Z", environmentId: "env-1", baseUrl: "https://work-vm.mshome.net:5178/" }),
      { status: "linked", at: "2026-09-05T10:00:00Z", environmentId: "env-1", baseUrl: "https://work-vm.mshome.net:5178", error: null },
    );
    assert.deepEqual(
      readConstructT3Link({ status: "failed", at: "2026-09-05T10:00:00Z", error: "ssh: connect timed out" }),
      { status: "failed", at: "2026-09-05T10:00:00Z", environmentId: null, baseUrl: null, error: "ssh: connect timed out" },
    );
  });
  it("treats anything malformed as never tried", () => {
    assert.isNull(readConstructT3Link(undefined));
    assert.isNull(readConstructT3Link("linked"));
    assert.isNull(readConstructT3Link({ status: "maybe", at: "2026-09-05T10:00:00Z" }));
    assert.isNull(readConstructT3Link({ status: "linked", at: "yesterday" }));
    assert.isNull(readConstructT3Link({ status: "linked" }));
  });
  it("is read from the instance's own half, with the VM's T3 opt-in and origin", () => {
    const state = readConstructMarkers(
      {},
      { t3code: true, t3BaseUrl: "https://far-vm.vpn.example.local:23011", t3Link: { status: "failed", at: "2026-09-05T10:00:00Z", error: "x" } },
    );
    assert.isTrue(state.t3Enabled);
    assert.equal(state.t3BaseUrl, "https://far-vm.vpn.example.local:23011");
    assert.equal(state.t3Link?.status, "failed");
    // A hand-edited file holding the STRING "false" is off, not truthy.
    assert.isFalse(readConstructMarkers({}, { t3code: "false" }).t3Enabled);
    assert.isNull(readConstructMarkers({}, {}).t3Enabled);
    assert.isNull(readConstructMarkers({}, { t3BaseUrl: "ftp://nope" }).t3BaseUrl);
  });
});

describe("recordConstructInstanceT3Link", () => {
  function writableFs(files: Record<string, string>) {
    const writes: Record<string, string> = {};
    const fs: ConstructFileSystem = {
      listDirectories: () => [],
      fileMtimeMs: (path) => (path in files || path in writes ? 1 : null),
      readTextFile: (path) => writes[path] ?? files[path] ?? null,
      writeTextFile: (path, text) => {
        writes[path] = text;
      },
    };
    return { fs, writes };
  }
  const LINK = { status: "linked" as const, at: "2026-09-05T10:00:00Z", environmentId: "env-1", baseUrl: "https://work-vm.mshome.net:5178", error: null };
  const FAILED = { status: "failed" as const, at: "2026-09-05T10:00:00Z", environmentId: null, baseUrl: null, error: "ssh" };

  it("writes the marker into a non-default instance's OWN file, keeping every other key", () => {
    const path = `${LOCAL_APP_DATA}\\The-Construct\\instances\\work-vm.json`;
    const { fs, writes } = writableFs({
      [path]: JSON.stringify({ version: 1, instance: "work-vm", provisionedCommit: PROVISIONED, t3Port: 5178 }),
    });
    const result = recordConstructInstanceT3Link(LOCAL_APP_DATA, "work-vm", SCRIPTS_DIR, LINK, fs, join);
    assert.isTrue(result.ok);
    const doc = JSON.parse(writes[path]!);
    assert.equal(doc.provisionedCommit, PROVISIONED);
    assert.equal(doc.t3Port, 5178);
    assert.equal(doc.instance, "work-vm");
    assert.deepEqual(doc.t3Link, { status: "linked", at: LINK.at, environmentId: "env-1", baseUrl: LINK.baseUrl });
    // ...and it reads back through the same reader the instances are collected with.
    assert.deepEqual(readConstructT3Link(doc.t3Link), LINK);
  });

  it("creates the file with the meta keys when the instance had none yet", () => {
    const path = `${LOCAL_APP_DATA}\\The-Construct\\instances\\far-vm.json`;
    const { fs, writes } = writableFs({});
    assert.isTrue(recordConstructInstanceT3Link(LOCAL_APP_DATA, "far-vm", SCRIPTS_DIR, FAILED, fs, join).ok);
    const doc = JSON.parse(writes[path]!);
    assert.equal(doc.version, 1);
    assert.equal(doc.instance, "far-vm");
    assert.deepEqual(doc.t3Link, { status: "failed", at: FAILED.at, error: "ssh" });
  });

  it("the default instance's marker goes to the legacy top level of .construct-settings.json", () => {
    const path = `${SCRIPTS_DIR}\\.construct-settings.json`;
    const { fs, writes } = writableFs({ [path]: JSON.stringify({ installedCommit: INSTALLED, t3code: true }) });
    assert.equal(constructT3LinkStorePath(LOCAL_APP_DATA, "agent-vm", SCRIPTS_DIR, join), path);
    assert.isTrue(recordConstructInstanceT3Link(LOCAL_APP_DATA, "agent-vm", SCRIPTS_DIR, LINK, fs, join).ok);
    const doc = JSON.parse(writes[path]!);
    assert.equal(doc.installedCommit, INSTALLED);
    assert.isTrue(doc.t3code);
    assert.isUndefined(doc.version);
    assert.equal(doc.t3Link.environmentId, "env-1");
  });

  it("refuses when nothing resolves, and says so", () => {
    const { fs } = writableFs({});
    assert.isFalse(recordConstructInstanceT3Link(LOCAL_APP_DATA, "agent-vm", null, LINK, fs, join).ok);
    assert.isFalse(recordConstructInstanceT3Link(LOCAL_APP_DATA, "Bad Name", SCRIPTS_DIR, LINK, fs, join).ok);
    const readOnly: ConstructFileSystem = { listDirectories: () => [], fileMtimeMs: () => null, readTextFile: () => null };
    const result = recordConstructInstanceT3Link(LOCAL_APP_DATA, "work-vm", SCRIPTS_DIR, LINK, readOnly, join);
    assert.isFalse(result.ok);
  });
});

describe("planConstructPairingLink", () => {
  const info = {
    scriptsDir: SCRIPTS_DIR,
    instances: [
      { name: "agent-vm", vmHost: "agent-vm.mshome.net", publicHost: null, hostAlias: "agent-vm", isDefault: true, provisionedCommit: null, channel: null, t3Port: null, t3Enabled: true, t3BaseUrl: null, t3Link: null },
      { name: "work-vm", vmHost: "work-vm.mshome.net", publicHost: null, hostAlias: "work-vm", isDefault: false, provisionedCommit: null, channel: null, t3Port: 5178, t3Enabled: null, t3BaseUrl: null, t3Link: null },
    ],
  };
  const withScript = makeFs({ files: { [`${SCRIPTS_DIR}\\${CONSTRUCT_PAIRING_LINK_SCRIPT}`]: { mtime: 1 } } });

  it("spawns PowerShell hidden on the script, naming the instance, with no console", () => {
    const planned = planConstructPairingLink("work-vm", info, "win32", withScript, join);
    assert.isTrue(planned.ok);
    if (!planned.ok) return;
    assert.equal(planned.plan.command, "powershell.exe");
    assert.equal(planned.plan.scriptPath, `${SCRIPTS_DIR}\\${CONSTRUCT_PAIRING_LINK_SCRIPT}`);
    assert.deepEqual([...planned.plan.args], [
      "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", planned.plan.scriptPath, "-InstanceName", "work-vm",
    ]);
    assert.notInclude(planned.plan.args, "cmd.exe");
  });

  it("the default instance is named too (the script resolves it to the default VM)", () => {
    const planned = planConstructPairingLink("agent-vm", info, "win32", withScript, join);
    assert.isTrue(planned.ok && planned.plan.args.includes("agent-vm"));
  });

  it("refuses an unknown or unusable name, a non-Windows host, a missing script and an absent Construct", () => {
    assert.isFalse(planConstructPairingLink("far-vm", info, "win32", withScript, join).ok);
    assert.isFalse(planConstructPairingLink("construct-x", info, "win32", withScript, join).ok);
    assert.isFalse(planConstructPairingLink("Work VM", info, "win32", withScript, join).ok);
    assert.isFalse(planConstructPairingLink("work-vm", info, "linux", withScript, join).ok);
    const noScript = planConstructPairingLink("work-vm", info, "win32", makeFs({}), join);
    assert.isFalse(noScript.ok);
    if (!noScript.ok) assert.include(noScript.error, CONSTRUCT_PAIRING_LINK_SCRIPT);
    assert.isFalse(planConstructPairingLink("work-vm", { ...info, scriptsDir: null }, "win32", withScript, join).ok);
    assert.isFalse(planConstructPairingLink("work-vm", null, "win32", withScript, join).ok);
  });
});

describe("parseConstructPairingLinkOutput", () => {
  it("takes the script's JSON line, whatever else landed on stdout", () => {
    const out = parseConstructPairingLinkOutput(
      'Warning: something\r\n{"ok":true,"instance":"work-vm","pairUrl":"https://work-vm.mshome.net:5178/pair#token=ABC","scopes":"administrative"}\r\n',
      { code: 0, stderr: "" },
    );
    assert.deepEqual(out, { ok: true, pairUrl: "https://work-vm.mshome.net:5178/pair#token=ABC", scopes: "administrative" });
  });
  it("carries the script's own failure reason", () => {
    const out = parseConstructPairingLinkOutput('{"ok":false,"instance":"far-vm","error":"could not reach far-vm over SSH"}\n', { code: 1, stderr: "" });
    assert.deepEqual(out, { ok: false, error: "could not reach far-vm over SSH" });
  });
  it("an unknown scope value is reported as standard, never as more", () => {
    const out = parseConstructPairingLinkOutput('{"ok":true,"pairUrl":"http://a:5177/pair#token=x","scopes":"root"}', { code: 0, stderr: "" });
    assert.isTrue(out.ok && out.scopes === "standard");
  });
  it("explains a script that printed nothing usable", () => {
    const crashed = parseConstructPairingLinkOutput("", { code: 1, stderr: "At line:1 char:1\nsomething broke\n" });
    assert.isFalse(crashed.ok);
    if (!crashed.ok) assert.include(crashed.error, "something broke");
    const silent = parseConstructPairingLinkOutput("", { code: 0, stderr: "" });
    assert.isFalse(silent.ok);
  });
});

describe("Construct Companion", () => {
  const base = "C:\\Users\\Alice Smith & Bob\\AppData\\Local";
  const executable = `${base}\\Programs\\ConstructCompanion\\ConstructCompanion.exe`;
  const marker = `${base}\\Programs\\ConstructCompanion\\install.json`;
  const files = {
    [executable]: { mtime: 1 },
    [marker]: { mtime: 1 },
    [`${base}\\The-Construct\\instances.json`]: {
      mtime: 1,
      text: JSON.stringify({ version: 1, instances: { "work-vm": {} } }),
    },
  };

  it("resolves the fixed Windows path without quoting or shell escaping", () => {
    assert.equal(resolveConstructCompanionPath(base, "D:\\Temp"), executable);
    assert.equal(resolveConstructCompanionPath(`${base}\\`, undefined), executable);
  });

  it("uses TEMP only when LOCALAPPDATA is absent and refuses relative paths", () => {
    assert.equal(resolveConstructCompanionPath(undefined, base), executable);
    assert.equal(resolveConstructCompanionPath("", base), executable);
    assert.isNull(resolveConstructCompanionPath(undefined, undefined));
    assert.isNull(resolveConstructCompanionPath("relative", undefined));
  });

  it("requires both the install marker and the executable, on Windows", () => {
    assert.equal(findConstructCompanion(base, undefined, "win32", makeFs({ files })), executable);
    assert.isNull(findConstructCompanion(base, undefined, "linux", makeFs({ files })));
    assert.isNull(
      findConstructCompanion(
        base,
        undefined,
        "win32",
        makeFs({
          files: {
            [executable]: files[executable],
          },
        }),
      ),
    );
    assert.isNull(
      findConstructCompanion(
        base,
        undefined,
        "win32",
        makeFs({
          files: {
            [marker]: files[marker],
          },
        }),
      ),
    );
  });

  function launchFixture() {
    const calls: unknown[][] = [];
    const errors: Error[] = [];
    const child = new EventEmitter();
    let unrefs = 0;
    Object.assign(child, {
      unref: () => {
        unrefs++;
      },
    });
    const spawn = ((...args: unknown[]) => {
      calls.push(args);
      return child;
    }) as unknown as typeof nodeSpawn;
    return {
      calls,
      errors,
      child,
      unrefs: () => unrefs,
      options: {
        localAppData: base,
        temp: undefined,
        platform: "win32",
        fs: makeFs({ files }),
        spawn,
        onError: (error: Error) => {
          errors.push(error);
        },
      },
    };
  }

  it("launches the host panel detached and returns before any process event", () => {
    const fixture = launchFixture();
    assert.isTrue(openConstructCompanion(null, fixture.options));
    assert.deepEqual(fixture.calls, [
      [
        executable,
        ["--panel"],
        {
          detached: true,
          stdio: "ignore",
          shell: false,
          windowsHide: true,
        },
      ],
    ]);
    assert.equal(fixture.unrefs(), 1);
    assert.equal(fixture.child.listenerCount("exit"), 0);
  });

  it("passes the selected registered instance as separate settings arguments", () => {
    const fixture = launchFixture();
    assert.isTrue(openConstructCompanion("work-vm", fixture.options));
    assert.deepEqual(fixture.calls[0]?.[1], ["--settings", "--instance", "work-vm"]);
    assert.isTrue(openConstructCompanion("agent-vm", fixture.options));
    assert.deepEqual(fixture.calls[1]?.[1], ["--settings", "--instance", "agent-vm"]);
  });

  it("uses the displayed registry when only the Companion install falls back to TEMP", () => {
    const fixture = launchFixture();
    const tempFiles = {
      ...files,
      [`${base}\\The-Construct\\instances.json`]: {
        mtime: 1,
        text: JSON.stringify({ version: 1, instances: { "agent-vm": null, "work-vm": {} } }),
      },
    };
    const options = {
      ...fixture.options,
      localAppData: undefined,
      temp: base,
      fs: makeFs({ files: tempFiles }),
    };
    // T3 synthesizes agent-vm without LOCALAPPDATA; TEMP must not retarget that row.
    assert.isTrue(openConstructCompanion("agent-vm", options));
    assert.deepEqual(fixture.calls[0]?.[1], ["--settings", "--instance", "agent-vm"]);
    assert.isFalse(openConstructCompanion("work-vm", options));
    assert.equal(fixture.calls.length, 1);
  });

  it("rejects unknown or malformed instances without falling back to the host panel", () => {
    const fixture = launchFixture();
    for (const name of ["missing-vm", "", "--panel", "work-vm & calc.exe"]) {
      assert.isFalse(openConstructCompanion(name, fixture.options));
    }
    assert.deepEqual(fixture.calls, []);
  });

  it("rechecks installation at activation time and never launches on other platforms", () => {
    const fixture = launchFixture();
    assert.isFalse(openConstructCompanion(null, { ...fixture.options, fs: makeFs({}) }));
    assert.isFalse(openConstructCompanion(null, { ...fixture.options, platform: "linux" }));
    assert.deepEqual(fixture.calls, []);
  });

  it("handles both asynchronous and synchronous spawn errors", () => {
    const fixture = launchFixture();
    assert.isTrue(openConstructCompanion(null, fixture.options));
    const error = new Error("spawn failed");
    fixture.child.emit("error", error);
    assert.deepEqual(fixture.errors, [error]);
    assert.isFalse(
      openConstructCompanion(null, {
        ...fixture.options,
        spawn: (() => {
          throw error;
        }) as unknown as typeof nodeSpawn,
      }),
    );
    assert.deepEqual(fixture.errors, [error, error]);
  });

  it("publishes freshly detected installation state on local refreshes", async () => {
    const options = {
      appVersion: "0.0.40-construct.abcdef12",
      localAppData: base,
      platform: "win32",
      runningAction: null,
      now: () => "now",
      joinPath: join,
    } as const;
    const installed = await checkConstructUpdates({
      ...options,
      previous: null,
      fs: makeFs({ files }),
    });
    assert.isTrue(installed.companionInstalled);
    const removed = await checkConstructUpdates({
      ...options,
      previous: installed,
      fs: makeFs({}),
    });
    assert.isFalse(removed.companionInstalled);
    const fallback = await checkConstructUpdates({
      ...options,
      localAppData: undefined,
      temp: base,
      previous: null,
      fs: makeFs({ files }),
    });
    assert.isTrue(fallback.companionInstalled);
  });
});
