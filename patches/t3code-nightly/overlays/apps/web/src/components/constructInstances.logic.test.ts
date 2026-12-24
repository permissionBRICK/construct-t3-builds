import { assert, describe, it } from "@effect/vitest";
import type { ConstructInstanceInfo, ConstructUpdateInfo } from "@t3tools/contracts/ipc";

import {
  CONSTRUCT_AUTO_LINK_RETRY_MS,
  constructConnectedInstanceNames,
  constructConnectionAuthFailed,
  constructInstanceForRemote,
  constructInstanceHasT3,
  constructLinkedInstanceNames,
  constructLinkMarkerKey,
  constructLinkedRemotes,
  constructRemoteEndpoint,
  getConstructRowAction,
  getConstructRowDetail,
  matchConstructRemoteToInstance,
  planConstructAuthRelink,
  planConstructAutoLink,
  planConstructProviderRows,
  planConstructRelink,
  planConstructSettingsButton,
} from "./constructInstances.logic.ts";

const INSTALLED = "dc44958114c7c43145c8f7830f6185235a1d752b";
const PROVISIONED = "b262652aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

function instance(over: Partial<ConstructInstanceInfo> & { name: string }): ConstructInstanceInfo {
  return {
    vmHost: `${over.name}.mshome.net`,
    publicHost: null,
    hostAlias: over.name,
    isDefault: false,
    provisionedCommit: null,
    channel: null,
    t3Port: null,
    t3Enabled: null,
    t3BaseUrl: null,
    t3Link: null,
    ...over,
  };
}

const AGENT = instance({ name: "agent-vm", isDefault: true, provisionedCommit: INSTALLED });
const WORK = instance({
  name: "work-vm",
  provisionedCommit: PROVISIONED,
  channel: "nightly",
});
const FAR = instance({
  name: "far-vm",
  vmHost: "buildbox.example.local",
  publicHost: "far-vm.vpn.example.local",
  provisionedCommit: INSTALLED,
  channel: "latest",
  // What Provision-AgentVM.ps1 published for it: the host forward's allocated port.
  t3Port: 23011,
});
const INSTANCES = [AGENT, FAR, WORK];

function info(over: Partial<ConstructUpdateInfo> = {}): ConstructUpdateInfo {
  return {
    companionInstalled: false,
    repo: "permissionBRICK/The-Construct",
    ref: "main",
    scriptsDir: "C:\\scripts",
    vmName: "agent-vm",
    vmHost: "agent-vm.mshome.net",
    instances: INSTANCES,
    installedCommit: INSTALLED,
    provisionedCommit: INSTALLED,
    latestCommit: null,
    constructUpdateAvailable: false,
    provisionStale: false,
    desktopVersion: "0.0.38-construct.bb8cb346",
    t3Version: "0.0.38",
    t3LatestVersion: "0.0.38",
    t3LatestByChannel: { latest: "0.0.38-construct.bb8cb346", nightly: null },
    t3UpdateAvailable: false,
    action: null,
    runningAction: null,
    checkedAt: "now",
    error: null,
    ...over,
  };
}

describe("constructRemoteEndpoint", () => {
  it("resolves host and port, including the scheme's default", () => {
    assert.deepEqual(constructRemoteEndpoint("https://work-vm.mshome.net:5178"), {
      host: "work-vm.mshome.net",
      port: 5178,
    });
    assert.deepEqual(constructRemoteEndpoint("https://WORK-VM.mshome.net/"), {
      host: "work-vm.mshome.net",
      port: 443,
    });
    assert.deepEqual(constructRemoteEndpoint("http://[fe80::1]:5177/"), {
      host: "fe80::1",
      port: 5177,
    });
  });

  it("answers null for anything that is not an http(s) URL", () => {
    assert.isNull(constructRemoteEndpoint("not a url"));
    assert.isNull(constructRemoteEndpoint("file:///etc/passwd"));
    assert.isNull(constructRemoteEndpoint(""));
  });
});

describe("matchConstructRemoteToInstance", () => {
  it("matches a local VM on its own T3 ports", () => {
    assert.equal(
      matchConstructRemoteToInstance("https://work-vm.mshome.net:5178", INSTANCES)?.name,
      "work-vm",
    );
    assert.equal(
      matchConstructRemoteToInstance("http://work-vm.mshome.net:5177/", INSTANCES)?.name,
      "work-vm",
    );
  });

  it("does NOT match a local VM's host on some other port", () => {
    // The host alone is not the key: a different service on the same machine is not
    // this VM's T3, and reprovisioning on that evidence would rebuild the wrong thing.
    assert.isNull(matchConstructRemoteToInstance("https://work-vm.mshome.net:8443", INSTANCES));
  });

  it("uses the port RECORDED for the instance when there is one", () => {
    const forwarded = [instance({ name: "work-vm", t3Port: 23011 })];
    assert.equal(
      matchConstructRemoteToInstance("https://work-vm.mshome.net:23011", forwarded)?.name,
      "work-vm",
    );
    assert.isNull(matchConstructRemoteToInstance("https://work-vm.mshome.net:5178", forwarded));
  });

  it("matches a service-published host on the port the provisioner PUBLISHED", () => {
    // far-vm's endpoint file records 23011 (see FAR), which is the port its host forward
    // was allocated — that is what the row matches on, and only that.
    assert.equal(
      matchConstructRemoteToInstance("https://far-vm.vpn.example.local:23011", INSTANCES)?.name,
      "far-vm",
    );
    assert.isNull(
      matchConstructRemoteToInstance("https://far-vm.vpn.example.local:5178", INSTANCES),
    );
  });

  it("matches a service-published VM whose port this PC has not seen when it is the ONLY claimant", () => {
    // No recorded port yet (provisioned before the port was written, or from another PC):
    // the host name is a per-VM name the service renders, so one claimant is not a
    // coincidence -- the row is offered and the next reprovision records the port.
    const unseen = [instance({ name: "far-vm", publicHost: "far-vm.vpn.example.local" })];
    assert.equal(matchConstructRemoteToInstance("https://far-vm.vpn.example.local:23011", unseen)?.name, "far-vm");
    assert.equal(matchConstructRemoteToInstance("https://far-vm.vpn.example.local:5178", unseen)?.name, "far-vm");
    // ...but a recorded port is exact again, and a LOCAL VM (no publicHost) on a non-T3
    // port never gets the host-only fallback.
    const recorded = [instance({ name: "far-vm", publicHost: "far-vm.vpn.example.local", t3Port: 23011 })];
    assert.isNull(matchConstructRemoteToInstance("https://far-vm.vpn.example.local:5178", recorded));
    const local = [instance({ name: "work-vm" })];
    assert.isNull(matchConstructRemoteToInstance("https://work-vm.mshome.net:9999", local));
    // Two service VMs claiming one host name without a recorded port match nothing.
    const two = [
      instance({ name: "far-vm", publicHost: "shared.vpn.example.local" }),
      instance({ name: "near-vm", publicHost: "shared.vpn.example.local" }),
    ];
    assert.isNull(matchConstructRemoteToInstance("https://shared.vpn.example.local:23011", two));
  });

  it("does NOT match on an ssh alias", () => {
    // `work-vm` is also the instance's ssh alias. An alias is a name in ~/.ssh/config
    // that nothing outside ssh resolves, so a linked HTTP origin that happens to equal
    // one is not evidence about which VM it is.
    const aliasOnly = [instance({ name: "work-vm", vmHost: "203.0.113.7", hostAlias: "work-vm" })];
    assert.isNull(matchConstructRemoteToInstance("https://work-vm:5178", aliasOnly));
    // ...while its actual sshHost still matches.
    assert.equal(matchConstructRemoteToInstance("https://203.0.113.7:5178", aliasOnly)?.name, "work-vm");
  });

  it("matches nothing for an unknown remote or an unusable URL", () => {
    assert.isNull(matchConstructRemoteToInstance("https://laptop.local:5178", INSTANCES));
    assert.isNull(matchConstructRemoteToInstance("not a url", INSTANCES));
  });

  it("refuses to guess when two instances claim one host and port", () => {
    const ambiguous = [
      instance({ name: "a-vm", publicHost: "shared.example", t3Port: 5178 }),
      instance({ name: "b-vm", publicHost: "shared.example", t3Port: 5178 }),
    ];
    assert.isNull(matchConstructRemoteToInstance("https://shared.example:5178", ambiguous));
    // ...but the same host on the port only ONE of them records is unambiguous.
    const split = [
      instance({ name: "a-vm", publicHost: "shared.example", t3Port: 5178 }),
      instance({ name: "b-vm", publicHost: "shared.example", t3Port: 23011 }),
    ];
    assert.equal(
      matchConstructRemoteToInstance("https://shared.example:23011", split)?.name,
      "b-vm",
    );
  });
});

describe("planConstructProviderRows", () => {
  const remotes = [
    { id: "1", baseUrl: "https://agent-vm.mshome.net:5178" },
    { id: "2", baseUrl: "https://work-vm.mshome.net:5178" },
    { id: "3", baseUrl: "https://far-vm.vpn.example.local:23011" },
  ];

  it("gives every linked remote a row, one per instance, with its OWN staleness", () => {
    const rows = planConstructProviderRows({ remotes, info: info() });
    assert.deepEqual(
      rows.map((r) => r.label),
      ["agent-vm", "work-vm", "far-vm"],
    );
    assert.equal(rows[0]!.provisionedCommit, INSTALLED);
    assert.isFalse(rows[0]!.provisionStale);
    // work-vm was provisioned with something else: only ITS row is stale.
    assert.equal(rows[1]!.provisionedCommit, PROVISIONED);
    assert.isTrue(rows[1]!.provisionStale);
    assert.isFalse(rows[2]!.provisionStale);
    assert.isTrue(rows.every((r) => r.canReprovision));
    assert.isTrue(rows.every((r) => r.installedCommit === INSTALLED));
  });

  it("reports each row's upstream release on ITS OWN channel", () => {
    const rows = planConstructProviderRows({
      remotes,
      info: info(),
      t3LatestByChannel: {
        latest: "0.0.38-construct.bb8cb346",
        nightly: "0.0.39-nightly.20260904.1-construct.4567cdef",
      },
    });
    const work = rows.find((r) => r.instanceName === "work-vm")!;
    const far = rows.find((r) => r.instanceName === "far-vm")!;
    assert.equal(work.t3LatestVersion, "0.0.39-nightly.20260904.1");
    assert.isTrue(work.t3UpdateAvailable);
    assert.equal(far.t3LatestVersion, "0.0.38");
    assert.isFalse(far.t3UpdateAvailable);
    // An instance whose channel this PC does not know says nothing rather than
    // borrowing the app's own answer.
    assert.isNull(rows.find((r) => r.instanceName === "agent-vm")!.t3LatestVersion);
  });

  it("offers a rebuild of the same release, never an older one", () => {
    const far = (latest: string) =>
      planConstructProviderRows({ remotes, info: info(), t3LatestByChannel: { latest } }).find(
        (r) => r.instanceName === "far-vm",
      )!;
    assert.isTrue(far("0.0.38-construct.0123abcd").t3UpdateAvailable);
    assert.isFalse(far("0.0.37-construct.0123abcd").t3UpdateAvailable);
    assert.isTrue(far("0.0.39-construct.0123abcd").t3UpdateAvailable);
  });

  it("updates T3 Code alone only when no reprovision is pending", () => {
    assert.equal(getConstructRowAction({ provisionStale: false, t3UpdateAvailable: true }), "update-t3");
    assert.equal(getConstructRowAction({ provisionStale: true, t3UpdateAvailable: true }), "reprovision");
    assert.equal(getConstructRowAction({ provisionStale: true, t3UpdateAvailable: false }), "reprovision");
    // A row with nothing pending still offers its plain Reprovision.
    assert.equal(getConstructRowAction({ provisionStale: false, t3UpdateAvailable: false }), "reprovision");
  });

  it("gives an unmatched remote a read-only row that says why", () => {
    const rows = planConstructProviderRows({
      remotes: [{ id: "x", baseUrl: "https://laptop.local:5178", label: "My laptop" }],
      info: info(),
    });
    // The laptop's row, then far-vm: the one instance with a T3 server that no linked
    // remote matches gets an UNLINKED row of its own (see "unlinked instances" below).
    assert.lengthOf(rows, 2);
    assert.equal(rows[0]!.label, "My laptop");
    assert.isNull(rows[0]!.instanceName);
    assert.isFalse(rows[0]!.canReprovision);
    assert.isTrue(rows[0]!.linked);
    assert.include(rows[0]!.note, "Not a Construct instance of this PC");
    assert.equal(getConstructRowDetail(rows[0]!), rows[0]!.note);
    assert.equal(rows[1]!.instanceName, "far-vm");
    assert.isFalse(rows[1]!.linked);
  });

  it("appends an UNLINKED row for every instance with a T3 server that no remote matches", () => {
    const rows = planConstructProviderRows({ remotes: [remotes[1]!], info: info() });
    assert.deepEqual(
      rows.map((r) => [r.label, r.linked, r.canLink]),
      [
        ["work-vm", true, false],
        ["far-vm", false, true],
      ],
    );
    const far = rows[1]!;
    assert.equal(far.id, "instance:far-vm");
    assert.equal(far.host, "far-vm.vpn.example.local");
    assert.equal(far.port, 23011);
    assert.isFalse(far.canReprovision);
    assert.include(getConstructRowDetail(far), "Not linked in this app yet");
    // agent-vm / work-vm state nothing about T3, so they are not offered: nothing to link.
    assert.isFalse(rows.some((r) => r.label === "agent-vm" && !r.linked));
  });

  it("an unlinked row explains a failed automatic link, and a removed connection", () => {
    const failed = instance({
      name: "far-vm",
      t3BaseUrl: "https://far-vm.vpn.example.local:23011",
      t3Link: { status: "failed", at: "2026-09-05T10:00:00Z", environmentId: null, baseUrl: null, error: "could not reach far-vm over SSH" },
    });
    const removed = instance({
      name: "work-vm",
      t3Enabled: true,
      t3Link: { status: "linked", at: "2026-09-05T10:00:00Z", environmentId: "env-1", baseUrl: "https://work-vm.mshome.net:5178", error: null },
    });
    const rows = planConstructProviderRows({ remotes: [], info: info({ instances: [failed, removed] }) });
    assert.include(rows[0]!.note, "could not reach far-vm over SSH");
    assert.equal(rows[0]!.host, "far-vm.vpn.example.local");
    assert.equal(rows[0]!.port, 23011);
    assert.include(rows[1]!.note, "removed from this app");
    assert.isTrue(rows.every((r) => r.canLink));
  });

  it("offers no Link either while another Construct action is running", () => {
    const rows = planConstructProviderRows({ remotes: [], info: info({ runningAction: "reprovision" }) });
    const far = rows.find((r) => r.instanceName === "far-vm")!;
    assert.isFalse(far.canLink);
    assert.include(far.note, "already running");
  });

  it("offers no button while another Construct action is running", () => {
    const rows = planConstructProviderRows({
      remotes: [remotes[1]!],
      info: info({ runningAction: "reprovision" }),
    });
    assert.isFalse(rows[0]!.canReprovision);
    assert.include(rows[0]!.note, "already running");
  });

  it("says nothing about staleness when a commit is unknown", () => {
    const rows = planConstructProviderRows({
      remotes: [remotes[1]!],
      info: info({ installedCommit: null }),
    });
    assert.isFalse(rows[0]!.provisionStale);
    const unknown = planConstructProviderRows({
      remotes: [remotes[1]!],
      info: info({ instances: [instance({ name: "work-vm" })] }),
    });
    assert.isNull(unknown[0]!.provisionedCommit);
    assert.isFalse(unknown[0]!.provisionStale);
    assert.include(getConstructRowDetail(unknown[0]!), "unknown");
  });

  it("renders nothing Construct-specific without Construct facts", () => {
    const rows = planConstructProviderRows({ remotes, info: null });
    assert.isTrue(rows.every((r) => r.instanceName === null));
  });

  it("writes a detail line that names what the row needs", () => {
    const rows = planConstructProviderRows({
      remotes: [remotes[1]!],
      info: info(),
      t3LatestByChannel: { nightly: "0.0.39-nightly.20260904.1-construct.4567cdef" },
    });
    const detail = getConstructRowDetail(rows[0]!);
    assert.include(detail, "provisioned b262652");
    assert.include(detail, "reprovision pending");
    assert.include(detail, "T3 Code 0.0.39-nightly.20260904.1 available");
  });

  it("matches a linked remote by t3Link environmentId without duplicating the instance row", () => {
    const vm = instance({
      name: "remote-vm",
      vmHost: "construct.example",
      publicHost: "remote-vm.example",
      t3Port: 443,
      t3Enabled: true,
      t3Link: {
        status: "linked",
        at: "2026-11-26T09:00:00Z",
        environmentId: "env-remote",
        baseUrl: "https://remote-vm.example:2310",
        error: null,
      },
    });
    const rows = planConstructProviderRows({
      remotes: [{ id: "env-remote", baseUrl: "https://remote-vm.example:2310", label: "remote-vm" }],
      info: info({ instances: [vm] }),
    });
    assert.lengthOf(rows, 1);
    assert.equal(rows[0]!.instanceName, "remote-vm");
    assert.isTrue(rows[0]!.linked);
  });
});

describe("stale nudges only a connected remote", () => {
  const env = (connected?: boolean) => ({
    environmentId: "work",
    label: "work-vm",
    displayUrl: "https://work-vm.mshome.net:5178",
    targetKind: "BearerConnectionTarget",
    ...(connected === undefined ? {} : { connected }),
  });
  it("a linked remote the app is not connected to is never reprovision-stale", () => {
    const remotes = constructLinkedRemotes([env(false)]);
    assert.equal(remotes[0]!.connected, false);
    const row = planConstructProviderRows({ remotes, info: info() }).find((candidate) => candidate.linked);
    assert.ok(row);
    assert.equal(row!.provisionStale, false);
  });
  it("a connected remote keeps the verdict, and an unknown state is treated as connected", () => {
    const connectedRow = planConstructProviderRows({ remotes: constructLinkedRemotes([env(true)]), info: info() }).find((candidate) => candidate.linked);
    const unknownRow = planConstructProviderRows({ remotes: constructLinkedRemotes([env()]), info: info() }).find((candidate) => candidate.linked);
    assert.equal(connectedRow!.provisionStale, unknownRow!.provisionStale);
    assert.equal(constructLinkedRemotes([env()])[0]!.connected, undefined);
  });
});

describe("constructLinkedRemotes", () => {
  const envs = [
    // The app's OWN bundled server. Not a remote whatever address it is reached at —
    // including a LAN one, which a URL-shaped guess would have rendered as a remote.
    {
      environmentId: "local",
      label: "This computer",
      displayUrl: "http://localhost:5177",
      targetKind: "PrimaryConnectionTarget",
    },
    {
      environmentId: "local-lan",
      label: "This computer (LAN)",
      displayUrl: "http://alice-pc.lan:5177",
      targetKind: "PrimaryConnectionTarget",
    },
    // Relay and ssh connections carry no http(s) origin to match on.
    { environmentId: "relay", label: "Cloud", displayUrl: null, targetKind: "RelayConnectionTarget" },
    { environmentId: "ssh", label: "Box", displayUrl: null, targetKind: "SshConnectionTarget" },
    {
      environmentId: "junk",
      label: "Broken",
      displayUrl: "not a url",
      targetKind: "BearerConnectionTarget",
    },
    // The real linked remotes — including one reached through a LOOPBACK tunnel, which a
    // URL-shaped guess would have dropped.
    {
      environmentId: "work",
      label: "work",
      displayUrl: "https://work-vm.mshome.net:5178",
      targetKind: "BearerConnectionTarget",
    },
    {
      environmentId: "far",
      label: "far",
      displayUrl: "https://far-vm.vpn.example.local:23011",
      targetKind: "BearerConnectionTarget",
    },
    {
      environmentId: "tunnelled",
      label: "through a tunnel",
      displayUrl: "http://localhost:18801",
      targetKind: "BearerConnectionTarget",
    },
  ];

  it("keeps the linked remotes, by connection KIND", () => {
    assert.deepEqual(
      constructLinkedRemotes(envs).map((r) => r.id),
      ["work", "far", "tunnelled"],
    );
  });

  it("never treats the app's own server as a remote, whatever its address", () => {
    assert.deepEqual(
      constructLinkedRemotes(envs.filter((e) => e.targetKind === "PrimaryConnectionTarget")),
      [],
    );
  });

  it("keeps a linked remote reached through a loopback tunnel", () => {
    assert.deepEqual(
      constructLinkedRemotes(envs).map((r) => r.baseUrl),
      [
        "https://work-vm.mshome.net:5178",
        "https://far-vm.vpn.example.local:23011",
        "http://localhost:18801",
      ],
    );
  });

  it("carries the address and the app's own label through", () => {
    const remotes = constructLinkedRemotes(envs);
    assert.equal(remotes[0]!.baseUrl, "https://work-vm.mshome.net:5178");
    assert.equal(remotes[0]!.label, "work");
  });

  it("feeds the planner, so the app's own server never becomes a row", () => {
    const rows = planConstructProviderRows({ remotes: constructLinkedRemotes(envs), info: info() });
    assert.deepEqual(
      rows.map((r) => r.label),
      ["work-vm", "far-vm", "through a tunnel"],
    );
  });
});

describe("constructInstanceHasT3", () => {
  it("counts a recorded origin, a recorded port or the VM's own opt-in", () => {
    assert.isTrue(constructInstanceHasT3(instance({ name: "a", t3Port: 5178 })));
    assert.isTrue(constructInstanceHasT3(instance({ name: "a", t3BaseUrl: "https://a.mshome.net:5178" })));
    assert.isTrue(constructInstanceHasT3(instance({ name: "a", t3Enabled: true })));
  });
  it("counts nothing for a VM whose state says T3 is off or says nothing", () => {
    assert.isFalse(constructInstanceHasT3(instance({ name: "a" })));
    assert.isFalse(constructInstanceHasT3(instance({ name: "a", t3Enabled: false })));
  });
});

describe("planConstructAutoLink", () => {
  const NOW = Date.parse("2026-09-05T12:00:00Z");
  // Every instance runs T3: the default local VM by its own opt-in, work-vm by a recorded
  // origin, far-vm by the port the provisioner published.
  const agent = instance({ name: "agent-vm", isDefault: true, t3Enabled: true });
  const work = instance({ name: "work-vm", t3BaseUrl: "https://work-vm.mshome.net:5178" });
  const far = instance({ name: "far-vm", vmHost: "buildbox.example.local", publicHost: "far-vm.vpn.example.local", t3Port: 23011 });
  const all = info({ instances: [agent, work, far] });
  const none = new Set<string>();

  it("links every instance with a T3 server that no linked remote matches -- the default one too", () => {
    assert.deepEqual(planConstructAutoLink({ info: all, remotes: [], inFlight: none, now: NOW }), ["agent-vm", "work-vm", "far-vm"]);
  });

  it("skips what is already linked, by the same match the Providers rows use", () => {
    const remotes = [
      { id: "1", baseUrl: "https://agent-vm.mshome.net:5178" },
      { id: "3", baseUrl: "https://far-vm.vpn.example.local:23011" },
    ];
    assert.deepEqual(constructLinkedInstanceNames(remotes, all.instances), new Set(["agent-vm", "far-vm"]));
    assert.deepEqual(planConstructAutoLink({ info: all, remotes, inFlight: none, now: NOW }), ["work-vm"]);
  });

  it("skips a VM without a T3 server: nothing to link", () => {
    const quiet = instance({ name: "quiet-vm" });
    assert.deepEqual(planConstructAutoLink({ info: info({ instances: [quiet] }), remotes: [], inFlight: none, now: NOW }), []);
  });

  it("never re-adds a connection the user removed (marker says linked, no remote matches)", () => {
    const removed = { ...work, t3Link: { status: "linked" as const, at: "2026-09-05T10:00:00Z", environmentId: "env-1", baseUrl: "https://work-vm.mshome.net:5178", error: null } };
    assert.deepEqual(planConstructAutoLink({ info: info({ instances: [removed] }), remotes: [], inFlight: none, now: NOW }), []);
  });

  it("backs off after a failure, then tries again", () => {
    const failedAt = new Date(NOW - 5 * 60 * 1000).toISOString();
    const failed = { ...far, t3Link: { status: "failed" as const, at: failedAt, environmentId: null, baseUrl: null, error: "ssh" } };
    const only = info({ instances: [failed] });
    assert.deepEqual(planConstructAutoLink({ info: only, remotes: [], inFlight: none, now: NOW }), []);
    assert.deepEqual(planConstructAutoLink({ info: only, remotes: [], inFlight: none, now: NOW + CONSTRUCT_AUTO_LINK_RETRY_MS }), ["far-vm"]);
    // An unparseable timestamp is not a reason to wait forever.
    const odd = { ...far, t3Link: { status: "failed" as const, at: "garbage", environmentId: null, baseUrl: null, error: "ssh" } };
    assert.deepEqual(planConstructAutoLink({ info: info({ instances: [odd] }), remotes: [], inFlight: none, now: NOW }), ["far-vm"]);
  });

  it("skips an attempt in flight, a running Construct action, and a PC without Construct", () => {
    assert.deepEqual(planConstructAutoLink({ info: all, remotes: [], inFlight: new Set(["work-vm"]), now: NOW }), ["agent-vm", "far-vm"]);
    assert.deepEqual(planConstructAutoLink({ info: info({ instances: [agent], runningAction: "reprovision" }), remotes: [], inFlight: none, now: NOW }), []);
    assert.deepEqual(planConstructAutoLink({ info: info({ instances: [agent], scriptsDir: null }), remotes: [], inFlight: none, now: NOW }), []);
    assert.deepEqual(planConstructAutoLink({ info: null, remotes: [], inFlight: none, now: NOW }), []);
  });
});

describe("planConstructRelink", () => {
  const work = instance({ name: "work-vm", t3BaseUrl: "https://work-vm.mshome.net:5178" });
  const far = instance({ name: "far-vm", vmHost: "buildbox.example.local", publicHost: "far-vm.vpn.example.local", t3Port: 23011 });
  const all = info({ instances: [work, far] });
  const none = new Set<string>();
  const remotes = [
    { id: "env-work", baseUrl: "https://work-vm.mshome.net:5178" },
    { id: "env-far", baseUrl: "https://far-vm.vpn.example.local:23011" },
    { id: "env-other", baseUrl: "https://elsewhere.example.com" },
  ];

  it("pairs again only the remotes whose session still has the old permissions", () => {
    assert.deepEqual(planConstructRelink({ info: all, remotes, legacy: new Set(["env-far"]), inFlight: none }), [
      { name: "far-vm", environmentId: "env-far", baseUrl: "https://far-vm.vpn.example.local:23011" },
    ]);
    assert.deepEqual(planConstructRelink({ info: all, remotes, legacy: none, inFlight: none }), []);
  });

  it("leaves a remote that is not an instance of this PC to the user, even a linked marker's", () => {
    const linked = { ...work, t3Link: { status: "linked" as const, at: "2026-09-05T10:00:00Z", environmentId: "env-work", baseUrl: "https://work-vm.mshome.net:5178", error: null } };
    const legacy = new Set(["env-work", "env-other"]);
    assert.deepEqual(
      planConstructRelink({ info: info({ instances: [linked] }), remotes, legacy, inFlight: none }).map((plan) => plan.name),
      ["work-vm"],
    );
  });

  it("finds a VM the user paired through an address of their own by its link marker's environment", () => {
    const marked = (name: string, environmentId: string) => ({
      status: "linked" as const,
      at: "2026-09-04T21:52:00Z",
      environmentId,
      baseUrl: `https://${name}.mshome.net:5178`,
      error: null,
    });
    const haus = instance({ name: "haus-vm", publicHost: "standpc.example.net", t3Port: 2301, t3Link: marked("haus-vm", "env-haus") });
    const proxied = { id: "env-haus", baseUrl: "https://t3haus.home.example.net:8443" };
    assert.equal(constructInstanceForRemote(proxied, [haus, work])?.name, "haus-vm");
    assert.deepEqual(planConstructRelink({ info: info({ instances: [haus, work] }), remotes: [proxied], legacy: new Set(["env-haus"]), inFlight: none }), [
      { name: "haus-vm", environmentId: "env-haus", baseUrl: "https://t3haus.home.example.net:8443" },
    ]);
    // The address decides first; two markers naming one environment decide nothing.
    const clone = instance({ name: "clone-vm", t3Link: marked("clone-vm", "env-haus") });
    assert.isNull(constructInstanceForRemote(proxied, [haus, clone]));
    assert.equal(constructInstanceForRemote({ id: "env-haus", baseUrl: "https://work-vm.mshome.net:5178" }, [haus, work])?.name, "work-vm");
  });

  it("plans one re-link per instance and skips one already in flight", () => {
    const twice = [
      { id: "env-a", baseUrl: "https://work-vm.mshome.net:5178" },
      { id: "env-b", baseUrl: "https://WORK-VM.mshome.net:5178/" },
    ];
    const legacy = new Set(["env-a", "env-b"]);
    assert.deepEqual(planConstructRelink({ info: all, remotes: twice, legacy, inFlight: none }).map((plan) => plan.environmentId), ["env-a"]);
    assert.deepEqual(planConstructRelink({ info: all, remotes: twice, legacy, inFlight: new Set(["work-vm"]) }), []);
  });

  it("does nothing while a Construct script runs or without Construct", () => {
    const legacy = new Set(["env-work"]);
    assert.deepEqual(planConstructRelink({ info: info({ instances: [work], runningAction: "reprovision" }), remotes, legacy, inFlight: none }), []);
    assert.deepEqual(planConstructRelink({ info: info({ instances: [work], scriptsDir: null }), remotes, legacy, inFlight: none }), []);
    assert.deepEqual(planConstructRelink({ info: null, remotes, legacy, inFlight: none }), []);
  });
});

describe("planConstructAuthRelink", () => {
  const lab = instance({ name: "lab-vm", t3BaseUrl: "https://lab-vm.mshome.net:5178" });
  const remotes = [
    { id: "env-lab", baseUrl: "https://lab-vm.mshome.net:5178" },
    { id: "env-other", baseUrl: "https://elsewhere.example.com" },
  ];
  const all = info({ instances: [lab] });
  const none = new Set<string>();
  const untried = new Map<string, string>();

  it("knows T3's refused direct credential from its blocked connection state", () => {
    const refused = { phase: "blocked", lastFailure: { reason: "authentication", hop: "server", via: "direct" } };
    assert.isTrue(constructConnectionAuthFailed(refused));
    assert.isTrue(constructConnectionAuthFailed({ phase: "blocked", lastFailure: { reason: "authentication", hop: "server" } }));
    assert.isFalse(constructConnectionAuthFailed({ phase: "blocked", lastFailure: { reason: "authentication", hop: "device" } }));
    assert.isFalse(constructConnectionAuthFailed({ phase: "blocked", lastFailure: { reason: "authentication", hop: "relay" } }));
    assert.isFalse(constructConnectionAuthFailed({ phase: "blocked", lastFailure: { reason: "authentication", hop: "server", via: "relay" } }));
    assert.isFalse(constructConnectionAuthFailed({ phase: "blocked", lastFailure: { reason: "authentication" } }));
    assert.isFalse(constructConnectionAuthFailed({ phase: "blocked", lastFailure: { reason: "configuration", hop: "server" } }));
    assert.isFalse(constructConnectionAuthFailed({ phase: "backoff", lastFailure: { reason: "network" } }));
    assert.isFalse(constructConnectionAuthFailed({ phase: "connected", lastFailure: null }));
    assert.isFalse(constructConnectionAuthFailed(null));
  });

  it("pairs a Construct VM whose credential was refused again, never another server", () => {
    const authFailed = new Set(["env-lab", "env-other"]);
    assert.deepEqual(planConstructAuthRelink({ info: all, remotes, authFailed, attempted: untried, inFlight: none }), [
      { name: "lab-vm", environmentId: "env-lab", baseUrl: "https://lab-vm.mshome.net:5178" },
    ]);
    assert.deepEqual(planConstructAuthRelink({ info: all, remotes, authFailed: none, attempted: untried, inFlight: none }), []);
  });

  it("tries once per marker, and again only after a newer pairing", () => {
    const authFailed = new Set(["env-lab"]);
    const attempted = new Map([["env-lab", constructLinkMarkerKey(lab)]]);
    assert.deepEqual(planConstructAuthRelink({ info: all, remotes, authFailed, attempted, inFlight: none }), []);
    const paired = {
      ...lab,
      t3Link: { status: "linked" as const, at: "2026-12-01T10:00:00Z", environmentId: "env-lab", baseUrl: null, error: null },
    };
    assert.deepEqual(
      planConstructAuthRelink({ info: info({ instances: [paired] }), remotes, authFailed, attempted, inFlight: none }).map((plan) => plan.name),
      ["lab-vm"],
    );
  });

  it("skips one in flight and does nothing while a Construct script runs", () => {
    const authFailed = new Set(["env-lab"]);
    assert.deepEqual(planConstructAuthRelink({ info: all, remotes, authFailed, attempted: untried, inFlight: new Set(["lab-vm"]) }), []);
    assert.deepEqual(
      planConstructAuthRelink({ info: info({ instances: [lab], runningAction: "reprovision" }), remotes, authFailed, attempted: untried, inFlight: none }),
      [],
    );
    assert.deepEqual(planConstructAuthRelink({ info: null, remotes, authFailed, attempted: untried, inFlight: none }), []);
  });
});

describe("constructConnectedInstanceNames", () => {
  it("names each connected instance once, matched by address or link marker, never a stopped one", () => {
    const work = instance({ name: "work-vm", t3BaseUrl: "https://work-vm.mshome.net:5178" });
    const agent = instance({ name: "agent-vm" });
    const haus = instance({
      name: "haus-vm",
      publicHost: "standpc.example.net",
      t3Port: 2301,
      t3Link: { status: "linked", at: "2026-10-16T15:43:00Z", environmentId: "env-haus", baseUrl: "https://t3haus.home.example.net:8443/", error: null },
    });
    const remotes = [
      { id: "env-work", baseUrl: "https://work-vm.mshome.net:5178", connected: true },
      { id: "env-work-again", baseUrl: "https://WORK-VM.mshome.net:5178/", connected: true },
      { id: "env-agent", baseUrl: "https://agent-vm.mshome.net:5178", connected: false },
      { id: "env-haus", baseUrl: "https://t3haus.home.example.net:8443", connected: true },
      { id: "env-other", baseUrl: "https://elsewhere.example.com", connected: true },
    ];
    assert.deepEqual(constructConnectedInstanceNames(remotes, [work, agent, haus]), ["haus-vm", "work-vm"]);
    assert.deepEqual(constructConnectedInstanceNames(remotes.slice(2, 3), [work, agent, haus]), []);
  });
});

describe("Companion Settings buttons", () => {
  const tooltip = "Install the Construct Companion (Update Construct installs it)";
  const remotes = [{ id: "work", baseUrl: "http://work-vm.mshome.net:5177" }];

  it("plans the host button from installation status", () => {
    assert.deepEqual(planConstructSettingsButton(false), { disabled: true, tooltip });
    assert.deepEqual(planConstructSettingsButton(true), { disabled: false, tooltip: null });
  });

  it("disables matched instance settings with the installation tooltip when absent", () => {
    const [row] = planConstructProviderRows({ remotes, info: info(), companionInstalled: false });
    assert.equal(row?.instanceName, "work-vm");
    assert.deepEqual(row?.settingsButton, { disabled: true, tooltip });
  });

  it("enables linked and unlinked settings during reprovision when installed", () => {
    const unlinked = instance({ name: "unlinked-vm", t3Enabled: true, t3Port: 5177 });
    const rows = planConstructProviderRows({
      remotes,
      companionInstalled: true,
      info: info({ runningAction: "reprovision", instances: [WORK, unlinked] }),
    });
    assert.deepEqual(
      rows.map((row) => row.instanceName),
      ["work-vm", "unlinked-vm"],
    );
    for (const row of rows) {
      assert.deepEqual(row.settingsButton, { disabled: false, tooltip: null });
      assert.isFalse(row.canReprovision);
    }
  });

  it("does not enable settings for an unmatched remote or an unknown installation", () => {
    const [unknown] = planConstructProviderRows({
      remotes: [{ id: "other", baseUrl: "http://other:5177" }],
      companionInstalled: true,
      info: info(),
    });
    assert.isNull(unknown?.instanceName);
    assert.isTrue(unknown?.settingsButton.disabled);
    const [missing] = planConstructProviderRows({ remotes, info: info() });
    assert.isTrue(missing?.settingsButton.disabled);
  });
});
