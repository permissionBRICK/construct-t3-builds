const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const repoRoot = path.resolve(__dirname, '..');
const ok = (name, value) => { assert.ok(value, name); console.log('PASS '+name); };
const buildDriver = fs.readFileSync(path.join(repoRoot, "bin", "build-t3code.sh"), "utf8");
const buildRecipe = fs.readFileSync(path.join(repoRoot, "bin", "t3code-build-recipe.sh"), "utf8");
const sourceBuild = buildDriver + "\n" + buildRecipe;
const transformManifest = fs.readFileSync(path.join(repoRoot, "patches", "t3code-release", "source-transforms.json"), "utf8");
const overlayRoot = path.join(repoRoot, "patches", "t3code-release", "overlays");
const overlayText = fs.readdirSync(overlayRoot, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile()).map((entry) => fs.readFileSync(path.join(entry.parentPath, entry.name), "utf8")).join("\n");
const sourceRecipe = transformManifest + "\n" + overlayText;
ok("source build: resolves the selected npm channel to an exact Git tag",
  /npm view "t3@\$\{NPM_TAG\}" version/.test(sourceBuild) && /TAG="v\$\{VERSION\}"/.test(sourceBuild) && /git clone --depth 1 --branch "\$\{TAG\}"/.test(sourceBuild));
ok("source build: falls back to codeload and preserves the upstream commit",
  /GIT_TERMINAL_PROMPT=0 git clone/.test(sourceBuild) && /codeload\.github\.com\/pingdotgg\/t3code\/tar\.gz\/refs\/tags\/\$\{TAG\}/.test(sourceBuild) &&
  /api\.github\.com\/repos\/pingdotgg\/t3code\/commits\/\$\{TAG\}/.test(sourceBuild) && /\.construct-upstream-commit/.test(sourceBuild));
ok("source build: prunes superseded dependency trees before its free-space gate",
  /for stale_dir in "\$\{CACHE_ROOT\}"\/\*\//.test(sourceBuild) &&
  /t3_build_prune_candidates "\$\{stale_dir\}"/.test(sourceBuild) &&
  sourceBuild.indexOf("for stale_dir") < sourceBuild.indexOf('available_kb="$(df'));
ok("source build: cache is keyed by the T3 version + patch recipe; the Construct commit is recorded, not compared",
  /BUILD_HASH="\$\(printf '%s\\n' "\$\{VERSION\}" "\$\{CHANNEL\}" "\$\{PATCH_HASH\}" \| sha256sum/.test(sourceBuild) && !/cached_construct/.test(sourceBuild) &&
  /T3CODE_BUILD_KEY/.test(sourceBuild) && /constructVersion, buildHash/.test(sourceBuild));
ok("source build: hashes the artifact recipe independently of the provisioning driver",
  /t3_build_integration_hash "\$\{RECIPE\}"/.test(buildDriver) &&
  !/sha256sum "\$\{build_script\}"/.test(buildDriver));
ok("source build: one patched server bundle feeds the VM and Desktop package",
  /pnpm run build:desktop/.test(sourceBuild) && /node "\$\{T3PARK_PATCHER\}" apply --bundle/.test(sourceBuild) &&
  /build-desktop-artifact\.ts/.test(sourceBuild) && /ln -sfn "\$\{SOURCE_DIR\}\/apps\/server\/dist\/bin\.mjs" "\$\{LAUNCHER\}"/.test(sourceBuild));
ok("source build: Windows compiler/NSIS dependencies stay in the VM",
  /mingw-w64/.test(sourceBuild) && /wine32:i386/.test(sourceBuild) && /x86_64-pc-windows-gnu/.test(sourceBuild) && /--target nsis --arch x64/.test(sourceBuild));
ok("source transforms: voice RPC, live cursor-safe insertion, Claude voice destination, and Construct updater are present",
  /voiceInput\.start/.test(sourceRecipe) && /active\.lastSetInput/.test(sourceRecipe) &&
  /kind: Schema\.Literal\(\\?"claude-code\\?"\)/.test(sourceRecipe) && /Update-T3Code\.ps1/.test(sourceRecipe));
ok("source transforms: stream PCM amplitude into the level of T3's recording controls",
  /readInt16LE/.test(sourceRecipe) && /Schema\.Literal\(\\?"level\\?"\)/.test(sourceRecipe) &&
  /setVoiceLevel\(event\.value\)/.test(sourceRecipe) && /level: voiceLevel/.test(sourceRecipe));
// Claude is one of T3's own transcription models on Construct servers, so stock clients can
// use it. Upstream's ChatComposer changes almost daily, so it only imports its speech input
// from Construct's wrapper and lends that wrapper its draft; T3's button, pill, shortcut and
// submit drive the live session while the chosen environment's model is Claude.
for (const channel of ["release", "nightly"]) {
  const manifest = JSON.parse(fs.readFileSync(path.join(repoRoot, "patches", `t3code-${channel}`, "source-transforms.json"), "utf8"));
  const composer = manifest.transforms.filter((t) => t.path === "apps/web/src/components/chat/ChatComposer.tsx");
  const voiceRoot = path.join(repoRoot, "patches", `t3code-${channel}`, "overlays", "apps", "web", "src", "voice");
  const hook = fs.readFileSync(path.join(voiceRoot, "useConstructVoiceInput.tsx"), "utf8");
  const wrapper = fs.readFileSync(path.join(voiceRoot, "constructSpeechInput.ts"), "utf8");
  const destination = fs.readFileSync(path.join(voiceRoot, "useClaudeVoiceDestination.tsx"), "utf8");
  const speech = manifest.transforms.filter((t) => t.path === "apps/web/src/speech/useEnvironmentSpeechInput.ts");
  const panel = manifest.transforms.filter((t) => t.path === "apps/web/src/components/settings/VoiceSettingsPanel.tsx");
  const keybindings = manifest.transforms.filter((t) => /src\/keybindings\.ts$/.test(t.path));
  ok(`voice input (${channel}): ChatComposer takes its speech input from Construct's wrapper and lends it the draft`,
    ["apps/web/src/voice/useConstructVoiceInput.tsx", "apps/web/src/voice/constructSpeechInput.ts", "apps/web/src/voice/useClaudeVoiceDestination.tsx"]
      .every((overlay) => manifest.overlays.includes(overlay)) && composer.length === 2 &&
    composer.some((t) => t.replace?.endsWith('from "../../voice/constructSpeechInput";')) &&
    composer.some((t) => t.after === "const speechInput = useEnvironmentSpeechInput({" &&
      /construct: \{[^]*promptRef,[^]*applyPromptReplacement: applyPromptReplacementStable,/.test(t.insert)));
  const speechButton = manifest.transforms.filter((t) => t.path === "apps/web/src/components/chat/ComposerSpeechButton.tsx");
  ok(`voice input (${channel}): the live Claude session replaces T3's recorder only while the environment's model is Claude`,
    /const claude = useConstructVoiceInput\(/.test(wrapper) &&
    /settings\.speechModelId === CLAUDE_SPEECH_MODEL_ID/.test(wrapper) &&
    /if \(!claude \|\| \(!usesClaude && claude\.state\.phase === "idle"\)\) return t3;/.test(wrapper) &&
    /draftHadText: true/.test(wrapper) && /freezesEditor: false/.test(wrapper) && /preview: null/.test(wrapper) &&
    manifest.overlays.includes("apps/web/src/voice/constructVoiceLevel.ts") &&
    speechButton.some((t) => /useConstructVoiceLevel/.test(t.insert || "")) &&
    speechButton.some((t) => /constructLevel\.active \? constructLevel\.history/.test(t.replace || "")) &&
    speech.length === 1 && /grant\?\.destination\.kind !== "claude-code" &&/.test(speech[0].insert));
  const serverRoot = path.join(repoRoot, "patches", `t3code-${channel}`, "overlays", "apps", "server", "src");
  const claudeSpeech = fs.readFileSync(path.join(serverRoot, "speech", "constructClaudeSpeech.ts"), "utf8");
  ok(`voice input (${channel}): the server lists Claude among T3's transcription models and moves saved choices to it`,
    manifest.overlays.includes("apps/server/src/speech/constructClaudeSpeech.ts") &&
    manifest.transforms.some((t) => t.path === "apps/server/src/server.ts" &&
      t.replace === "withConstructClaudeSpeech(SpeechService.layer).pipe(") &&
    manifest.transforms.some((t) => t.path === "apps/server/src/environment/ServerEnvironment.ts" &&
      /voiceInputSpeechModel: constructVoiceInputEnabled\(/.test(t.insert || "")) &&
    /claudeSpeechModel\(active, engine\.language\(\)\)/.test(claudeSpeech) &&
    /transcribeWithClaude\(pcmBytes\)/.test(claudeSpeech) && /streamWithClaude/.test(claudeSpeech) &&
    /selectEnvironmentSpeechModel\(connection, CLAUDE_SPEECH_MODEL_ID\)/.test(destination) &&
    /chooseAudioDestination\(\{ kind: "environment", environmentId \}\)/.test(destination));
  ok(`voice input (${channel}): Voice settings offer Claude and a Construct VM is chosen once by default`,
    panel.some((t) => /useClaudeVoicePicker\(\)/.test(t.insert || "")) &&
    panel.some((t) => /constructClaudeVoice\.options/.test(t.insert || "")) &&
    panel.some((t) => /constructClaudeVoice\.choose\(value\)/.test(t.insert || "")) &&
    /voiceInputDefault === true/.test(fs.readFileSync(path.join(voiceRoot, "claudeVoiceDestination.ts"), "utf8")) &&
    /if \(choice !== null\) \{\n\s*writeDefaultDecided\(\);/.test(destination));
  ok(`voice input (${channel}): Alt+Q is a dictation shortcut, the send waits for the final transcript`,
    keybindings.length === 2 && keybindings.every((t) => /key: "alt\+q", command: "composer\.dictation"/.test(t.insert)) &&
    /if \(!active\.submit\) active\.submit = submit;/.test(hook) &&
    /voiceSubmission\.submit\(promptRef\.current\)/.test(hook));
}
// Auto-link (plan §4.12 "T3 Desktop topology"): the Desktop app links every VM with a T3
// server on its own, through a hidden host script; the same in BOTH inventories.
for (const channel of ["release", "nightly"]) {
  const manifest = JSON.parse(fs.readFileSync(path.join(repoRoot, "patches", `t3code-${channel}`, "source-transforms.json"), "utf8"));
  const inserts = manifest.transforms.map((t) => (t.insert || t.replace || "")).join("\n");
  const companionDesktopPath = "apps/desktop/src/updates/ConstructUpdates.ts";
  const companionRowPath = "apps/web/src/components/settings/ConstructProviderRow.tsx";
  const companionLogicPath = "apps/web/src/components/constructInstances.logic.ts";
  const channelOverlayRoot = path.join(repoRoot, "patches", `t3code-${channel}`, "overlays");
  const companionDesktop = fs.readFileSync(path.join(channelOverlayRoot, companionDesktopPath), "utf8");
  const companionRow = fs.readFileSync(path.join(channelOverlayRoot, companionRowPath), "utf8");
  const companionLogic = fs.readFileSync(path.join(channelOverlayRoot, companionLogicPath), "utf8");
  ok(`Companion (${channel}): both renderer overlays and the desktop overlay are inventoried`,
    [companionDesktopPath, companionRowPath, companionLogicPath].every(p => manifest.overlays.includes(p)));
  ok(`Companion (${channel}): one typed bridge activation method is wired through IPC`,
    /openConstructCompanion: \(instanceName: string \| null\) => Promise<boolean>/.test(inserts) &&
    /CONSTRUCT_OPEN_COMPANION_CHANNEL = "desktop:construct-open-companion"/.test(inserts) &&
    /ipcRenderer\.invoke\(IpcChannels\.CONSTRUCT_OPEN_COMPANION_CHANNEL, instanceName\)/.test(inserts) &&
    /yield\* ipc\.handle\(openConstructCompanion\)/.test(inserts) &&
    // The device agent's panel when the agent runs, else the Companion.
    /ConstructUpdates\.openConstructPanel\(instanceName,/.test(inserts) &&
    /return openConstructCompanion\(instanceName, options\);/.test(companionDesktop));
  ok(`Companion (${channel}): installation status survives the update-state schema`,
    /ConstructUpdateInfoSchema = Schema\.Struct\(\{\s*companionInstalled: Schema\.Boolean,/.test(inserts));
  ok(`Companion (${channel}): activation keeps the shared CLI contract and detached argv launch`,
    /\["--panel"\]/.test(companionDesktop) &&
    /\["--settings", "--instance", instanceName\]/.test(companionDesktop) &&
    /detached: true, stdio: "ignore", shell: false/.test(companionDesktop) &&
    /child\.unref\(\)/.test(companionDesktop) &&
    /"Programs", "ConstructCompanion", "ConstructCompanion\.exe"/.test(companionDesktop) &&
    /"install\.json"/.test(companionDesktop));
  ok(`Companion (${channel}): host and named Settings buttons consume the installation plan`,
    /instanceName=\{null\}/.test(companionRow) &&
    /instanceName=\{row\.instanceName\} state=\{row\.settingsButton\}/.test(companionRow) &&
    /openConstructCompanion\(instanceName\)/.test(companionRow) &&
    /disabled=\{state\.disabled\}/.test(companionRow) &&
    /Install the Construct Companion \(Update Construct installs it\)/.test(companionLogic));
  ok(`auto-link (${channel}): the overlay files are listed and mounted at the root`,
    manifest.overlays.includes("apps/web/src/components/ConstructAutoLink.tsx") &&
    manifest.overlays.includes("apps/web/src/components/constructInstances.link.ts") &&
    /<ConstructAutoLink \/>/.test(inserts));
  ok(`auto-link (${channel}): the bridge mints a link and records the marker (IPC both ways)`,
    /linkConstructInstance: \(name: string\) => Promise<ConstructPairingLinkResult>/.test(inserts) &&
    /recordConstructInstanceT3Link: \(name: string, link: ConstructT3LinkInfo\) => Promise<boolean>/.test(inserts) &&
    /CONSTRUCT_LINK_INSTANCE_CHANNEL/.test(inserts) && /CONSTRUCT_RECORD_T3_LINK_CHANNEL/.test(inserts) &&
    /ConstructUpdates\.mintConstructPairingLink\(name, info, environment\.platform, constructAgentOptions\)/.test(inserts) &&
    /runConstructPairingLink\(planned\.plan\)/.test(companionDesktop) &&
    /ConstructUpdates\.recordConstructInstanceT3Link\(/.test(inserts));
  ok(`auto-link (${channel}): \`t3 auth pairing create --scopes administrative\` exists in the patched build`,
    /Flag\.[sS]tring\("scopes"\)/.test(inserts) && /\.value === "administrative"\n\s*\? AuthStandardClientScopes\n/.test(inserts));
}
const autoLink = fs.readFileSync(path.join(repoRoot, "patches", "t3code-release", "overlays", "apps", "web", "src", "components", "ConstructAutoLink.tsx"), "utf8");
ok("auto-link: the renderer links off the planner and never twice per session",
  /planConstructAutoLink\(/.test(autoLink) && /attemptedRef\.current\.add\(name\)/.test(autoLink) && /linkConstructInstance\(\{ bridge, name, connectPairing \}\)/.test(autoLink));
for (const channel of ["release", "nightly"]) {
  const components = path.join(repoRoot, "patches", `t3code-${channel}`, "overlays", "apps", "web", "src", "components");
  const relink = fs.readFileSync(path.join(components, "ConstructAutoLink.tsx"), "utf8");
  const relinkLink = fs.readFileSync(path.join(components, "constructInstances.link.ts"), "utf8");
  ok(`auto-link (${channel}): a VM whose session still has T3's old permissions is paired again once per session, in place`,
    /sessionHasLegacyPermissions\(session\.value\)/.test(relink) && /planConstructRelink\(\{/.test(relink) &&
    /relinkAttemptedRef\.current\.add\(plan\.name\)/.test(relink) &&
    /host: input\.baseUrl,\n\s*pairingCode: token,\n\s*expectedEnvironmentId: input\.environmentId,/.test(relinkLink));
  const providerRow = fs.readFileSync(path.join(components, "settings", "ConstructProviderRow.tsx"), "utf8");
  ok(`auto-link (${channel}): Link pairs a VM the app saved under another address as its route, once the user confirms`,
    /\{ pairingUrl: minted\.pairUrl, expectedEnvironmentId: routeOf\.environmentId \}/.test(relinkLink) &&
    /"\/\.well-known\/t3\/environment"/.test(relinkLink) &&
    /savedEnvironments: environments\.map\(\(environment\) => environment\.entry\),\n\s*confirmRoute:/.test(providerRow) &&
    /requestConfirmDialog\(/.test(providerRow));
  ok(`auto-link (${channel}): upstream's pair-again notice is dismissed by a layout effect for the VMs Construct re-links`,
    /useLayoutEffect\(\(\) => \{[^}]*setLocalStorageItem\(`t3code:permission-update:v1:\$\{environmentId\}`/.test(relink));
}
// The new Construct: T3 Desktop is a client of the device agent's local API through ONE module;
// the Construct update is part of T3's own update control, with no notice of its own; the web
// UI without Desktop asks the VM through fixed CLI calls. The same in BOTH inventories.
for (const channel of ["release", "nightly"]) {
  const manifest = JSON.parse(fs.readFileSync(path.join(repoRoot, "patches", `t3code-${channel}`, "source-transforms.json"), "utf8"));
  const overlays = path.join(repoRoot, "patches", `t3code-${channel}`, "overlays");
  const read = (file) => fs.readFileSync(path.join(overlays, file), "utf8");
  const inserts = manifest.transforms.map((t) => (t.insert || t.replace || t.import || "")).join("\n");
  const agent = read("apps/desktop/src/construct/ConstructAgent.ts");
  ok(`agent (${channel}): one integration module, imported by overlays only, never by an upstream file`,
    manifest.overlays.includes("apps/desktop/src/construct/ConstructAgent.ts") &&
    !/construct\/ConstructAgent/.test(inserts) &&
    /from "\.\.\/construct\/ConstructAgent\.ts"/.test(read("apps/desktop/src/updates/ConstructUpdates.ts")) &&
    /from "\.\.\/\.\.\/construct\/ConstructAgent\.ts"/.test(read("apps/desktop/src/ipc/methods/constructVault.ts")));
  ok(`agent (${channel}): the token file is found as the agent writes it, and the token stays in the main process`,
    /"Construct", "agent", "endpoint\.json"/.test(agent) && /"construct-agent", "endpoint\.json"/.test(agent) &&
    /Authorization: `Bearer \$\{token\}`/.test(agent) && !/token/i.test(read("packages/contracts/src/constructVmUpdate.ts")) &&
    !manifest.transforms.some((t) => t.path === "apps/desktop/src/preload.ts" && /agent|token/i.test(t.insert || "")));
  ok(`agent (${channel}): capabilities both ways (apiFeatures from health, this build's features on every request)`,
    /body\.apiFeatures/.test(agent) && /X-Construct-Client-Features/.test(agent));
  const vaultIpc = read("apps/desktop/src/ipc/methods/constructVault.ts");
  const v1FeaturesBlock = /const CONSTRUCT_AGENT_V1_FEATURES[\s\S]*?;/.exec(agent)?.[0] ?? "";
  ok(`agent (${channel}): displayed vault approvals are reported only when the agent advertises vault-approvals-displayed`,
    /CONSTRUCT_AGENT_CLIENT_FEATURES[\s\S]*?"vault-approvals-displayed"/.test(agent) &&
    v1FeaturesBlock !== "" && !/"vault-approvals-displayed"/.test(v1FeaturesBlock) &&
    /if \(!agent\.has\("vault-approvals-displayed"\)\) return;/.test(agent) &&
    /agent\.call\("POST", "\/api\/vault\/approvals\/displayed"/.test(agent) &&
    /ConstructAgent\.reportConstructAgentDisplayed\(agent, input\.ids\)/.test(vaultIpc));
  ok(`agent (${channel}): T3 Desktop updates are queried and triggered only when the agent advertises t3-desktop-update`,
    /CONSTRUCT_AGENT_CLIENT_FEATURES[\s\S]*?"t3-desktop-update"/.test(agent) &&
    v1FeaturesBlock !== "" && !/"t3-desktop-update"/.test(v1FeaturesBlock) &&
    /if \(agent\.has\("t3-desktop-update"\)\)/.test(agent) &&
    /agent\.call\("GET", "\/api\/t3-desktop\/update"\)/.test(agent) &&
    /agent\.call\("POST", "\/api\/t3-desktop\/update\/install"\)/.test(agent));
  ok(`update control (${channel}): no own notice; the sidebar control shows and starts Construct's update`,
    !manifest.overlays.includes("apps/web/src/components/ConstructUpdateNotification.tsx") &&
    !/ConstructUpdateNotification/.test(inserts) &&
    manifest.transforms.some((t) => t.path === "apps/web/src/components/sidebar/SidebarUpdatePill.tsx" &&
      t.replace === "const state = useConstructUpdateState(useDesktopUpdateState());") &&
    /ConstructUpdates\.launchConstructAgentUpdate\(constructAgentOptions,\s*info\)/.test(inserts));
  const vmUpdate = read("apps/server/src/constructVmUpdate.ts");
  ok(`update control (${channel}): the web UI asks the VM with fixed argv, no shell, one run at a time`,
    /\["update", "status", "--json"\]/.test(vmUpdate) && /\["update", "run", "--json"\]/.test(vmUpdate) &&
    /shell: false/.test(vmUpdate) && /running \?\?=/.test(vmUpdate) &&
    /\[WS_METHODS\.constructVmUpdateRun\]: AuthEnvironmentMaintainScope/.test(inserts));
  const peerCaWeb = read("apps/web/src/state/constructPeerCa.ts");
  const peerCaLogic = read("apps/web/src/state/constructPeerCa.logic.ts");
  ok(`peer CA trust (${channel}): overlays, IPC, RPCs, startup loader, and peerLinks wrapper are wired`,
    [
      "packages/contracts/src/constructPeerCa.ts",
      "apps/server/src/constructPeerCa.ts",
      "apps/desktop/src/construct/ConstructPeerCa.ts",
      "apps/desktop/src/ipc/methods/constructPeerCa.ts",
      "apps/web/src/state/constructPeerCa.logic.ts",
      "apps/web/src/state/constructPeerCa.ts",
    ].every((file) => manifest.overlays.includes(file)) &&
    /CONSTRUCT_RESOLVE_PEER_CA_CHANNEL = "desktop:construct-resolve-peer-ca"/.test(inserts) &&
    /\[WS_METHODS\.constructTrustPeerCa\]: AuthAccessWriteScope/.test(inserts) &&
    /\[WS_METHODS\.constructReadLocalCa\]: AuthAccessReadScope/.test(inserts) &&
    /constructPeerCa: true/.test(inserts) &&
    /constructPeerCaStartupLayer/.test(inserts) &&
    /withConstructPeerCa\(/.test(inserts) &&
    /createConstructPeerCaCommands\(connectionAtomRuntime\)/.test(peerCaWeb) &&
    /createEnvironmentRpcCommand\(runtime,\s*\{\s*label:\s*"construct-peer-ca:trust",\s*tag:\s*WS_METHODS\.constructTrustPeerCa/.test(peerCaLogic) &&
    !/\bcreateRuntimeCommand\s*\(/.test(peerCaWeb) &&
    !/\bcreateRuntimeCommand\s*\(/.test(peerCaLogic));
}
