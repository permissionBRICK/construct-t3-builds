import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ConstructInstanceInfo } from "@t3tools/contracts/ipc";
import { AsyncResult } from "effect/reactivity";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  connection: null as unknown,
  environments: [] as unknown[],
  // The props of every Button rendered, newest last.
  buttons: [] as Array<{ readonly "aria-label"?: string; readonly disabled?: boolean; readonly onClick?: () => void }>,
  add: vi.fn((_toast: { title: string }) => "toast"),
  connectPairing: vi.fn(async (_input: unknown): Promise<unknown> => null),
  bridge: {
    linkConstructInstance: vi.fn(async (_name: string) => ({
      ok: true as const,
      pairUrl: "https://lab-vm.example.test:5178/pair#token=NEWTOKEN",
      scopes: "administrative" as const,
    })),
    recordConstructInstanceT3Link: vi.fn(async () => true),
  },
}));
vi.mock("@effect/atom-react", () => ({ useAtomValue: () => state.connection }));
vi.mock("~/connection/catalog", () => ({ environmentCatalog: { stateAtom: () => null } }));
vi.mock("~/connection/onboarding", () => ({ connectPairing: {} }));
vi.mock("~/confirmDialog", () => ({ requestConfirmDialog: vi.fn() }));
vi.mock("../../env", () => ({ isElectron: true }));
vi.mock("../../hooks/useLocalStorage", () => ({ setLocalStorageItem: () => {} }));
vi.mock("../../state/session", () => ({ environmentSession: { sessionStateAtom: () => null } }));
vi.mock("../../state/desktopUpdate", () => ({ useDesktopUpdateState: () => null }));
vi.mock("../../state/environments", () => ({
  useEnvironments: () => ({ environments: state.environments }),
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => state.connectPairing }));
vi.mock("../constructUpdate", () => ({ setConstructLinkedRemotes: () => {}, startConstructUpdate: vi.fn() }));
vi.mock("../constructUpdate.logic", () => ({ getConstructUpdateInfo: () => null }));
vi.mock("../ui/toast", () => ({
  toastManager: { add: state.add, close: vi.fn() },
  stackedThreadToast: (toast: unknown) => toast,
}));
vi.mock("../ui/button", () => ({
  Button: (props: (typeof state.buttons)[number]) => {
    state.buttons.push(props);
    return null;
  },
}));
vi.mock("../ui/tooltip", () => ({ Tooltip: () => null, TooltipPopup: () => null, TooltipTrigger: () => null }));
vi.mock("./settingsLayout", () => ({ SettingsSection: () => null }));

import { relinkConstructCredential, resetConstructAuthRelink } from "../ConstructAutoLink";
import { pairedEntry } from "../constructInstances.test-fixtures";
import { ConstructRelinkButton } from "./ConstructProviderRow";

const LAB: ConstructInstanceInfo = {
  name: "lab-vm",
  vmHost: "lab-vm.mshome.net",
  publicHost: null,
  hostAlias: "lab-vm",
  isDefault: false,
  provisionedCommit: null,
  channel: "latest",
  t3Port: 5178,
  t3Enabled: true,
  t3BaseUrl: "https://lab-vm.example.test:5178",
  t3Link: null,
};
const ENVIRONMENT_ID = EnvironmentId.make("env-lab");

const CONNECTED = AsyncResult.success({ phase: "connected", lastFailure: null });
const REFUSED = AsyncResult.success({
  phase: "blocked",
  lastFailure: {
    _tag: "ConnectionBlockedError",
    reason: "authentication",
    hop: "server",
    via: "direct",
    detail: "The environment credential is invalid.",
  },
});

// The button is the only element and is mocked, so React DOM needs no real DOM.
const container = {
  nodeType: 1,
  tagName: "DIV",
  namespaceURI: "http://www.w3.org/1999/xhtml",
  addEventListener() {},
  removeEventListener() {},
  ownerDocument: null,
};
let root: Root | undefined;
beforeEach(() => {
  vi.clearAllMocks();
  resetConstructAuthRelink();
  state.buttons = [];
  state.connection = REFUSED;
  state.environments = [
    { environmentId: ENVIRONMENT_ID, entry: pairedEntry(ENVIRONMENT_ID, "https://lab-vm.example.test:5178/") },
  ];
  state.connectPairing.mockImplementation(async () => AsyncResult.success("env-lab"));
  vi.stubGlobal("window", { desktopBridge: state.bridge, HTMLIFrameElement: class {} });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});
afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
  vi.unstubAllGlobals();
});

async function render(disabled = false) {
  await act(async () => {
    root ??= createRoot(container as never);
    root.render(<ConstructRelinkButton environmentId={ENVIRONMENT_ID} instance={LAB} disabled={disabled} />);
  });
}

const relinkButton = () => state.buttons.findLast((props) => props["aria-label"] === "Re-link lab-vm");

it("offers Re-link when the VM refuses the saved credential and pairs again on click", async () => {
  await render();
  const button = relinkButton();
  expect(button).toBeDefined();
  expect(button!.disabled).toBe(false);
  await act(async () => {
    button!.onClick!();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(state.bridge.linkConstructInstance).toHaveBeenCalledWith("lab-vm");
  expect(state.connectPairing).toHaveBeenCalledWith({
    host: "https://lab-vm.example.test:5178/",
    pairingCode: "NEWTOKEN",
    expectedEnvironmentId: "env-lab",
  });
  expect(state.add.mock.calls.map(([toast]) => toast.title)).toEqual(["Re-linked lab-vm"]);
});

it("reports a failed manual re-link", async () => {
  state.bridge.linkConstructInstance.mockResolvedValueOnce({ ok: false, error: "ssh failed." } as never);
  await render();
  await act(async () => {
    relinkButton()!.onClick!();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(state.connectPairing).not.toHaveBeenCalled();
  expect(state.add.mock.calls.map(([toast]) => toast.title)).toEqual(["Could not re-link lab-vm"]);
});

it("offers nothing while the connection is fine", async () => {
  state.connection = CONNECTED;
  await render();
  expect(relinkButton()).toBeUndefined();
});

it("is disabled while a Construct action runs", async () => {
  await render(true);
  expect(relinkButton()!.disabled).toBe(true);
});

it("disables Re-link while an automatic re-link is already in flight and does not mint twice", async () => {
  let finishMint!: (value: { ok: true; pairUrl: string; scopes: "administrative" }) => void;
  state.bridge.linkConstructInstance.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finishMint = resolve;
      }),
  );
  const autoAttempt = relinkConstructCredential({
    bridge: state.bridge,
    instance: LAB,
    environmentId: ENVIRONMENT_ID,
    baseUrl: "https://lab-vm.example.test:5178/",
    connectPairing: state.connectPairing as never,
  });
  await render();
  expect(relinkButton()!.disabled).toBe(true);
  await act(async () => {
    relinkButton()!.onClick!();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(state.bridge.linkConstructInstance).toHaveBeenCalledTimes(1);
  await act(async () => {
    finishMint({ ok: true, pairUrl: "https://lab-vm.example.test:5178/pair#token=NEWTOKEN", scopes: "administrative" });
    await autoAttempt;
  });
  expect(relinkButton()!.disabled).toBe(false);
});

it("offers nothing for a T3 Connect bearer profile or relay auth failure", async () => {
  const entry = pairedEntry(ENVIRONMENT_ID, "https://lab-vm.example.test:5178/");
  const t3Connect = {
    ...entry,
    profile: {
      ...entry.profile,
      value: entry.profile._tag === "Some" ? { ...entry.profile.value, authorization: "t3-connect" as const } : undefined,
    },
  };
  state.environments = [{ environmentId: ENVIRONMENT_ID, entry: t3Connect }];
  await render();
  expect(relinkButton()).toBeUndefined();
});
