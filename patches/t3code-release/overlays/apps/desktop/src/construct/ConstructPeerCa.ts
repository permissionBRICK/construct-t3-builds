// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off - performs bounded
// TLS handshakes from the Desktop main process against the PC's trusted CAs to extract the
// non-public root CA certificate of a peer environment the user is linking.
import type { ConstructPeerCaResolveResult } from "@t3tools/contracts/constructPeerCa";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import * as NodeTls from "node:tls";

const MAX_URLS = 16;
const MAX_URL_LENGTH = 2_048;
const DEFAULT_TIMEOUT_MS = 4_000;
const MAX_CA_FILES = 32;
const MAX_CA_FILE_BYTES = 64 * 1024;
const PEM_BLOCK_PATTERN = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g;
const CONSTRUCT_CA_FILE_PATTERN = /^construct-t3-ca(?:-[A-Za-z0-9._-]+)?\.crt$/i;
const CERT_ERROR_PATTERN =
  /CERT|SELF_SIGNED|UNABLE_TO_(?:GET|VERIFY)|INVALID_(?:CA|PURPOSE)|PATH_LENGTH_EXCEEDED|HOSTNAME_MISMATCH|ERR_TLS_CERT_ALTNAME_INVALID/;

export interface ParsedTrustAnchor {
  readonly fingerprint256: string;
  readonly pem: string;
  readonly cert: NodeCrypto.X509Certificate;
}

export interface TrustCandidateSet {
  readonly bundledPems: ReadonlyArray<string>;
  readonly bundledFingerprints: ReadonlySet<string>;
  readonly bundledCerts: ReadonlyArray<NodeCrypto.X509Certificate>;
  readonly customCerts: ReadonlyArray<ParsedTrustAnchor>;
}

export type OriginProbeOutcome =
  | { readonly kind: "trusted"; readonly certificate: string }
  | { readonly kind: "public" }
  | { readonly kind: "cert_error" }
  | { readonly kind: "unreachable" }
  | { readonly kind: "unresolved" };

export interface ResolveConstructPeerCaOptions {
  readonly platform?: string;
  readonly localAppData?: string | undefined;
  readonly timeoutMs?: number;
  readonly now?: () => number;
  readonly bundledPems?: ReadonlyArray<string>;
  readonly systemPems?: ReadonlyArray<string>;
  readonly extraPems?: ReadonlyArray<string>;
  readonly constructCaPems?: ReadonlyArray<string>;
}

function safeGetCACertificates(
  type: "bundled" | "system" | "extra",
): ReadonlyArray<string> {
  try {
    if (typeof NodeTls.getCACertificates === "function") {
      return NodeTls.getCACertificates(type);
    }
  } catch {
    // Fall back below.
  }
  return type === "bundled" ? NodeTls.rootCertificates : [];
}

/**
 * Reads Construct's saved VM CA files under `%LOCALAPPDATA%\The-Construct\artifacts\t3code\`
 * (`construct-t3-ca.crt` and `construct-t3-ca-<vm>.crt`). Used alongside the OS trust store
 * so VM CAs written by Construct are always available even if the runtime misses a store entry.
 */
export function readConstructT3CaFiles(options: {
  readonly platform?: string;
  readonly localAppData?: string | undefined;
}): ReadonlyArray<string> {
  const localAppData = options.localAppData?.trim();
  if (!localAppData) return [];
  const pathMod = options.platform === "win32" ? NodePath.win32 : NodePath.posix;
  if (!pathMod.isAbsolute(localAppData)) return [];
  const dir = pathMod.join(localAppData, "The-Construct", "artifacts", "t3code");
  let entries: string[];
  try {
    entries = NodeFS.readdirSync(dir);
  } catch {
    return [];
  }
  const pems: string[] = [];
  for (const name of entries.filter((entry) => CONSTRUCT_CA_FILE_PATTERN.test(entry)).slice(0, MAX_CA_FILES)) {
    const filePath = pathMod.join(dir, name);
    try {
      const stat = NodeFS.statSync(filePath);
      if (!stat.isFile() || stat.size > MAX_CA_FILE_BYTES) continue;
      const text = NodeFS.readFileSync(filePath, "utf8");
      const blocks = text.match(PEM_BLOCK_PATTERN) ?? [];
      pems.push(...blocks);
    } catch {
      // Ignore unreadable individual CA files.
    }
  }
  return pems;
}

function parseAnchor(pem: string, nowMs: number): ParsedTrustAnchor | null {
  try {
    const cert = new NodeCrypto.X509Certificate(pem);
    const validToMs = Date.parse(cert.validTo);
    if (!Number.isFinite(validToMs) || validToMs <= nowMs) return null;
    const isSelfSigned =
      cert.subject === cert.issuer &&
      (() => {
        try {
          return cert.verify(cert.publicKey);
        } catch {
          return false;
        }
      })();
    if (!cert.ca && !isSelfSigned) return null;
    return {
      fingerprint256: cert.fingerprint256,
      pem: `${cert.toString().trimEnd()}\n`,
      cert,
    };
  } catch {
    return null;
  }
}

export function buildTrustCandidateSet(options: ResolveConstructPeerCaOptions = {}): TrustCandidateSet {
  const nowMs = (options.now ?? Date.now)();
  const bundledPems = options.bundledPems ?? safeGetCACertificates("bundled");
  const systemPems = options.systemPems ?? safeGetCACertificates("system");
  const extraPems = options.extraPems ?? safeGetCACertificates("extra");
  const constructCaPems =
    options.constructCaPems ??
    readConstructT3CaFiles({
      platform: options.platform ?? process.platform,
      localAppData: options.localAppData,
    });

  const bundledFingerprints = new Set<string>();
  const bundledCerts: NodeCrypto.X509Certificate[] = [];
  for (const pem of bundledPems) {
    try {
      const cert = new NodeCrypto.X509Certificate(pem);
      if (!bundledFingerprints.has(cert.fingerprint256)) {
        bundledFingerprints.add(cert.fingerprint256);
        bundledCerts.push(cert);
      }
    } catch {
      // Skip malformed entry.
    }
  }

  const customByFingerprint = new Map<string, ParsedTrustAnchor>();
  for (const pem of [...systemPems, ...extraPems, ...constructCaPems]) {
    const parsed = parseAnchor(pem, nowMs);
    if (parsed === null || bundledFingerprints.has(parsed.fingerprint256)) continue;
    if (!customByFingerprint.has(parsed.fingerprint256)) {
      customByFingerprint.set(parsed.fingerprint256, parsed);
    }
  }

  return {
    bundledPems,
    bundledFingerprints,
    bundledCerts,
    customCerts: [...customByFingerprint.values()],
  };
}

function checkIssuedSafe(
  subject: NodeCrypto.X509Certificate,
  issuer: NodeCrypto.X509Certificate,
): boolean {
  try {
    return subject.checkIssued(issuer);
  } catch {
    return false;
  }
}

/**
 * Given a verified peer certificate chain (DER buffers ordered leaf -> top), determines whether
 * the chain anchored at a public (bundled) CA or a custom CA trusted on this PC.
 */
export function matchVerifiedChainRoot(
  chainDer: ReadonlyArray<Buffer>,
  candidates: TrustCandidateSet,
): Extract<OriginProbeOutcome, { readonly kind: "trusted" | "public" | "unresolved" }> {
  const chain: NodeCrypto.X509Certificate[] = [];
  for (const raw of chainDer) {
    try {
      chain.push(new NodeCrypto.X509Certificate(raw));
    } catch {
      // Ignore malformed DER entry.
    }
  }
  if (chain.length === 0) return { kind: "unresolved" };

  // Walk from the top-most certificate down so we prefer the root trust anchor.
  for (let index = chain.length - 1; index >= 0; index -= 1) {
    const current = chain[index]!;
    if (candidates.bundledFingerprints.has(current.fingerprint256)) {
      return { kind: "public" };
    }
    const exactCustom = candidates.customCerts.find(
      (candidate) => candidate.fingerprint256 === current.fingerprint256,
    );
    if (exactCustom !== undefined) {
      return { kind: "trusted", certificate: exactCustom.pem };
    }
    if (candidates.bundledCerts.some((bundled) => checkIssuedSafe(current, bundled))) {
      return { kind: "public" };
    }
    const issuingCustom = candidates.customCerts.find((candidate) =>
      checkIssuedSafe(current, candidate.cert),
    );
    if (issuingCustom !== undefined) {
      return { kind: "trusted", certificate: issuingCustom.pem };
    }
  }

  return { kind: "unresolved" };
}

function extractPeerChainDer(socket: NodeTls.TLSSocket): ReadonlyArray<Buffer> {
  const chain: Buffer[] = [];
  const seen = new Set<string>();
  let current: NodeTls.DetailedPeerCertificate | undefined = socket.getPeerCertificate(true);
  while (current && Buffer.isBuffer(current.raw) && current.raw.length > 0) {
    const key = current.fingerprint256 || current.raw.toString("base64");
    if (seen.has(key)) break;
    seen.add(key);
    chain.push(current.raw);
    const next: NodeTls.DetailedPeerCertificate | undefined = current.issuerCertificate;
    if (!next || next === current) break;
    current = next;
  }
  return chain;
}

function isCertificateError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && typeof current === "object" && current !== null; depth += 1) {
    const code = (current as { readonly code?: unknown }).code;
    if (typeof code === "string" && CERT_ERROR_PATTERN.test(code)) return true;
    current = (current as { readonly cause?: unknown }).cause;
  }
  return false;
}

function probeHttpsOrigin(
  originUrl: URL,
  candidates: TrustCandidateSet,
  timeoutMs: number,
): Promise<OriginProbeOutcome> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (outcome: OriginProbeOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(outcome);
    };

    const host = originUrl.hostname.replace(/^\[(.*)\]$/, "$1");
    const port = originUrl.port ? Number.parseInt(originUrl.port, 10) : 443;
    if (!host || !Number.isInteger(port) || port < 1 || port > 65_535) {
      resolve({ kind: "unreachable" });
      return;
    }
    // RFC 6066 forbids IP literals in TLS SNI.
    const servername = NodeNet.isIP(host) === 0 ? host : undefined;
    const ca = [
      ...candidates.bundledPems,
      ...candidates.customCerts.map((entry) => entry.pem),
    ];

    let socket: NodeTls.TLSSocket;
    try {
      socket = NodeTls.connect(
        {
          host,
          port,
          ...(servername === undefined ? {} : { servername }),
          ca,
          rejectUnauthorized: true,
        },
        () => {
          const chain = extractPeerChainDer(socket);
          finish(matchVerifiedChainRoot(chain, candidates));
        },
      );
    } catch {
      resolve({ kind: "unreachable" });
      return;
    }

    socket.on("error", (error) => {
      finish(isCertificateError(error) ? { kind: "cert_error" } : { kind: "unreachable" });
    });
    const timer = setTimeout(() => finish({ kind: "unreachable" }), timeoutMs);
  });
}

/**
 * Combines per-URL probe outcomes across a target machine's HTTPS addresses:
 * - Any URL verified against a custom CA returns `trusted` with all unique matched root CAs.
 * - Else any TLS certificate failure returns `unresolved` (never masks a custom-CA route behind
 *   a public relay URL).
 * - Else any publicly trusted URL returns `public` (no custom CA needed).
 * - Else returns `unresolved`.
 */
export function combineProbeOutcomes(
  outcomes: ReadonlyArray<OriginProbeOutcome>,
): ConstructPeerCaResolveResult {
  const trusted: string[] = [];
  const seen = new Set<string>();
  let sawCertError = false;
  let sawPublic = false;

  for (const outcome of outcomes) {
    if (outcome.kind === "trusted") {
      if (!seen.has(outcome.certificate)) {
        seen.add(outcome.certificate);
        trusted.push(outcome.certificate);
      }
    } else if (outcome.kind === "cert_error") {
      sawCertError = true;
    } else if (outcome.kind === "public") {
      sawPublic = true;
    }
  }

  if (trusted.length > 0) return { status: "trusted", certificates: trusted };
  if (sawCertError) return { status: "unresolved", certificates: [] };
  if (sawPublic) return { status: "public", certificates: [] };
  return { status: "unresolved", certificates: [] };
}

/**
 * Resolves any non-public root CA certificate(s) that this Desktop PC already trusts for the
 * given peer HTTPS URL(s). Never returns certificates for untrusted endpoints.
 */
export async function resolveConstructPeerCa(
  rawUrls: ReadonlyArray<string>,
  options: ResolveConstructPeerCaOptions = {},
): Promise<ConstructPeerCaResolveResult> {
  const uniqueOrigins = new Map<string, URL>();
  for (const raw of rawUrls.slice(0, MAX_URLS)) {
    if (typeof raw !== "string" || raw.length > MAX_URL_LENGTH) continue;
    let parsed: URL;
    try {
      parsed = new URL(raw.trim());
    } catch {
      continue;
    }
    if (parsed.protocol !== "https:") continue;
    if (!uniqueOrigins.has(parsed.origin)) uniqueOrigins.set(parsed.origin, parsed);
  }
  if (uniqueOrigins.size === 0) {
    return { status: "unresolved", certificates: [] };
  }

  const candidates = buildTrustCandidateSet(options);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const outcomes = await Promise.all(
    [...uniqueOrigins.values()].map((originUrl) =>
      probeHttpsOrigin(originUrl, candidates, timeoutMs),
    ),
  );
  return combineProbeOutcomes(outcomes);
}
