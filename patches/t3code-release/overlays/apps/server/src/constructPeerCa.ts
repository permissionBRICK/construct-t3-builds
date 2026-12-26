// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalDateInEffect:off - reads/persists
// peer CA root certificates in the server's state directory and updates Node's default CA list.
import {
  ConstructPeerCaError,
  type ConstructLocalCaResult,
  type ConstructTrustPeerCaResult,
} from "@t3tools/contracts/constructPeerCa";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeTls from "node:tls";

import * as ServerConfig from "./config.ts";

export const PEER_CA_FILE_NAME = "construct-peer-cas.pem";
export const CONSTRUCT_LOCAL_CA_PATH = "/etc/construct/t3code-ca.crt";

const MAX_CERTS_PER_CALL = 8;
const MAX_STORED_CERTS = 64;
const MAX_PEM_BYTES = 16 * 1024;
const PEM_BLOCK_PATTERN = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g;

export interface ValidatedPeerCa {
  readonly fingerprint256: string;
  readonly pem: string;
}

export interface PeerCaTlsApi {
  readonly getCACertificates?:
    | ((type?: "default" | "system" | "bundled" | "extra") => ReadonlyArray<string>)
    | undefined;
  readonly setDefaultCACertificates?: ((certs: ReadonlyArray<string>) => void) | undefined;
}

const defaultTlsApi: PeerCaTlsApi = {
  getCACertificates:
    typeof NodeTls.getCACertificates === "function"
      ? (type) => NodeTls.getCACertificates(type)
      : undefined,
  setDefaultCACertificates:
    typeof NodeTls.setDefaultCACertificates === "function"
      ? (certs) => NodeTls.setDefaultCACertificates(certs)
      : undefined,
};

/**
 * Validates one PEM certificate string as a trust anchor (either a CA certificate with
 * `CA:TRUE`, or a self-signed certificate whose signature verifies against its own key).
 * Rejects multi-cert bundles, expired certs, oversized inputs, and non-CA leaf certs.
 */
export function validateTrustAnchorPem(
  rawPem: string,
  nowMs: number = Date.now(),
): ValidatedPeerCa {
  if (typeof rawPem !== "string" || Buffer.byteLength(rawPem, "utf8") > MAX_PEM_BYTES) {
    throw new Error("Certificate exceeds maximum allowed size.");
  }
  const trimmed = rawPem.trim();
  const blocks = trimmed.match(PEM_BLOCK_PATTERN);
  if (!blocks || blocks.length !== 1 || blocks[0] !== trimmed) {
    throw new Error("Expected a single PEM-encoded X.509 certificate.");
  }
  let cert: NodeCrypto.X509Certificate;
  try {
    cert = new NodeCrypto.X509Certificate(blocks[0]);
  } catch {
    throw new Error("Certificate is not a valid X.509 PEM certificate.");
  }
  const validToMs = Date.parse(cert.validTo);
  if (!Number.isFinite(validToMs) || validToMs <= nowMs) {
    throw new Error("Certificate has expired.");
  }
  const isSelfSigned =
    cert.subject === cert.issuer &&
    (() => {
      try {
        return cert.verify(cert.publicKey);
      } catch {
        return false;
      }
    })();
  if (!cert.ca && !isSelfSigned) {
    throw new Error("Certificate must be a CA or self-signed root certificate.");
  }
  return {
    fingerprint256: cert.fingerprint256,
    pem: `${cert.toString().trimEnd()}\n`,
  };
}

/** Parses persisted PEM certificates, dropping invalid or expired entries and deduplicating. */
export function parsePersistedPeerCas(
  bundleText: string,
  nowMs: number = Date.now(),
): ReadonlyArray<ValidatedPeerCa> {
  const blocks = bundleText.match(PEM_BLOCK_PATTERN) ?? [];
  const byFingerprint = new Map<string, ValidatedPeerCa>();
  for (const block of blocks) {
    try {
      const validated = validateTrustAnchorPem(block, nowMs);
      byFingerprint.set(validated.fingerprint256, validated);
    } catch {
      // Drop expired or corrupt entries on reload.
    }
  }
  const all = [...byFingerprint.values()];
  return all.length > MAX_STORED_CERTS ? all.slice(all.length - MAX_STORED_CERTS) : all;
}

function fingerprintOfPem(pem: string): string | null {
  try {
    return new NodeCrypto.X509Certificate(pem).fingerprint256;
  } catch {
    return null;
  }
}

/**
 * Adds `pems` into Node's in-process default CA store without discarding existing roots.
 * Preserves non-enumerable OpenSSL stores when `getCACertificates("default")` is empty.
 */
export function installPeerCasInProcess(
  pems: ReadonlyArray<string>,
  tlsApi: PeerCaTlsApi = defaultTlsApi,
): number {
  if (pems.length === 0) return 0;
  if (!tlsApi.getCACertificates || !tlsApi.setDefaultCACertificates) return 0;
  const current = tlsApi.getCACertificates("default");
  // Match upstream DesktopTelemetryReceiver: empty list means non-enumerable --use-openssl-ca roots.
  if (current.length === 0) return 0;
  const known = new Set<string>();
  for (const existing of current) {
    const fp = fingerprintOfPem(existing);
    if (fp !== null) known.add(fp);
  }
  const toAdd: string[] = [];
  for (const pem of pems) {
    const fp = fingerprintOfPem(pem);
    if (fp === null || known.has(fp)) continue;
    known.add(fp);
    toAdd.push(pem);
  }
  if (toAdd.length === 0) return 0;
  tlsApi.setDefaultCACertificates([...current, ...toAdd]);
  return toAdd.length;
}

export function peerCaBundlePath(baseDir: string): string {
  return NodePath.join(baseDir, PEER_CA_FILE_NAME);
}

// Serialize concurrent writes/installs for the same server baseDir (e.g. Link several… batch).
const baseDirLocks = new Map<string, Promise<void>>();

async function withBaseDirLock<T>(baseDir: string, fn: () => Promise<T>): Promise<T> {
  const key = NodePath.resolve(baseDir);
  const previous = baseDirLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => gate);
  baseDirLocks.set(key, tail);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (baseDirLocks.get(key) === tail) baseDirLocks.delete(key);
  }
}

export interface PeerCaStoreOptions {
  readonly tls?: PeerCaTlsApi;
  readonly now?: () => number;
}

/** Loads any persisted peer CA roots from `<baseDir>/construct-peer-cas.pem` into this process. */
export async function loadPersistedConstructPeerCas(
  baseDir: string,
  options: PeerCaStoreOptions = {},
): Promise<number> {
  const filePath = peerCaBundlePath(baseDir);
  let text: string;
  try {
    text = await NodeFSP.readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return 0;
    return 0;
  }
  const valid = parsePersistedPeerCas(text, (options.now ?? Date.now)());
  if (valid.length === 0) return 0;
  return installPeerCasInProcess(
    valid.map((entry) => entry.pem),
    options.tls ?? defaultTlsApi,
  );
}

/**
 * Validates, persists and immediately trusts the given peer root CA certificate(s) so
 * outbound peer-link requests from this server accept peers signed by those CAs.
 */
export const trustConstructPeerCa = (
  baseDir: string,
  rawCertificates: ReadonlyArray<string>,
  options: PeerCaStoreOptions = {},
): Effect.Effect<ConstructTrustPeerCaResult, ConstructPeerCaError> =>
  Effect.tryPromise({
    try: async () => {
      if (rawCertificates.length > MAX_CERTS_PER_CALL) {
        throw new Error(`At most ${MAX_CERTS_PER_CALL} certificates may be trusted per request.`);
      }
      const nowMs = (options.now ?? Date.now)();
      const incoming = rawCertificates.map((pem) => validateTrustAnchorPem(pem, nowMs));
      return await withBaseDirLock(baseDir, async () => {
        const filePath = peerCaBundlePath(baseDir);
        let existingText = "";
        try {
          existingText = await NodeFSP.readFile(filePath, "utf8");
        } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
        }
        const existing = parsePersistedPeerCas(existingText, nowMs);
        const byFingerprint = new Map(existing.map((entry) => [entry.fingerprint256, entry]));
        let added = 0;
        for (const cert of incoming) {
          if (!byFingerprint.has(cert.fingerprint256)) added += 1;
          byFingerprint.set(cert.fingerprint256, cert);
        }
        const mergedAll = [...byFingerprint.values()];
        const merged =
          mergedAll.length > MAX_STORED_CERTS
            ? mergedAll.slice(mergedAll.length - MAX_STORED_CERTS)
            : mergedAll;
        if (added > 0 || merged.length !== existing.length) {
          await NodeFSP.mkdir(NodePath.dirname(filePath), { recursive: true });
          const tempPath = `${filePath}.tmp-${process.pid}-${NodeCrypto.randomBytes(6).toString("hex")}`;
          const content = merged.map((entry) => entry.pem).join("");
          await NodeFSP.writeFile(tempPath, content, { encoding: "utf8", mode: 0o600 });
          await NodeFSP.rename(tempPath, filePath);
        }
        installPeerCasInProcess(
          merged.map((entry) => entry.pem),
          options.tls ?? defaultTlsApi,
        );
        return { added, total: merged.length };
      });
    },
    catch: (cause) =>
      new ConstructPeerCaError({
        message: cause instanceof Error ? cause.message : "Could not trust peer CA certificate.",
      }),
  });

/**
 * Reads this VM's own Construct T3 HTTPS root CA (`/etc/construct/t3code-ca.crt`, or
 * `T3CODE_CA_HANDOFF`), returning `null` on machines without one.
 */
export function readConstructLocalCaSync(options?: {
  readonly path?: string;
  readonly now?: () => number;
  readonly env?: NodeJS.ProcessEnv;
}): ConstructLocalCaResult {
  const caPath =
    options?.path ??
    ((options?.env ?? process.env).T3CODE_CA_HANDOFF?.trim() || CONSTRUCT_LOCAL_CA_PATH);
  try {
    const stat = NodeFS.statSync(caPath);
    if (!stat.isFile() || stat.size > MAX_PEM_BYTES) return { certificate: null };
    const text = NodeFS.readFileSync(caPath, "utf8");
    const validated = validateTrustAnchorPem(text, (options?.now ?? Date.now)());
    return { certificate: validated.pem };
  } catch {
    return { certificate: null };
  }
}

export const readConstructLocalCa = (): Effect.Effect<ConstructLocalCaResult> =>
  Effect.sync(() => readConstructLocalCaSync());

/** Loads persisted peer CA roots when the server starts, before PeerLinks probes any peer. */
export const constructPeerCaStartupLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    yield* Effect.promise(() => loadPersistedConstructPeerCas(config.baseDir)).pipe(
      Effect.catchCause(() => Effect.void),
    );
  }),
);
