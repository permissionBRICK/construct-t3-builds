// @effect-diagnostics nodeBuiltinImport:off - generates disposable test X.509 CAs and runs a
// loopback HTTPS server to verify runtime CA trust persistence and loading.
import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttps from "node:https";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTls from "node:tls";

import {
  installPeerCasInProcess,
  loadPersistedConstructPeerCas,
  parsePersistedPeerCas,
  peerCaBundlePath,
  readConstructLocalCaSync,
  trustConstructPeerCa,
  validateTrustAnchorPem,
} from "./constructPeerCa.ts";

function makeTestCerts(dir: string, cn: string, days = 2) {
  const caKey = NodePath.join(dir, `${cn}-ca.key`);
  const caCrt = NodePath.join(dir, `${cn}-ca.crt`);
  const leafKey = NodePath.join(dir, `${cn}-leaf.key`);
  const leafCsr = NodePath.join(dir, `${cn}-leaf.csr`);
  const leafCrt = NodePath.join(dir, `${cn}-leaf.crt`);
  const extFile = NodePath.join(dir, `${cn}-ext.cnf`);

  NodeChildProcess.execFileSync("openssl", [
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-keyout",
    caKey,
    "-out",
    caCrt,
    "-days",
    String(days),
    "-nodes",
    "-subj",
    `/CN=Construct Local CA (${cn})`,
    "-addext",
    "basicConstraints=critical,CA:TRUE",
  ], { stdio: "ignore" });

  NodeChildProcess.execFileSync("openssl", [
    "req",
    "-newkey",
    "rsa:2048",
    "-keyout",
    leafKey,
    "-out",
    leafCsr,
    "-nodes",
    "-subj",
    "/CN=127.0.0.1",
  ], { stdio: "ignore" });

  NodeFS.writeFileSync(extFile, "subjectAltName=IP:127.0.0.1\nbasicConstraints=CA:FALSE\n");
  NodeChildProcess.execFileSync("openssl", [
    "x509",
    "-req",
    "-in",
    leafCsr,
    "-CA",
    caCrt,
    "-CAkey",
    caKey,
    "-CAcreateserial",
    "-out",
    leafCrt,
    "-days",
    String(days),
    "-extfile",
    extFile,
  ], { stdio: "ignore" });

  return {
    caPem: NodeFS.readFileSync(caCrt, "utf8"),
    leafPem: NodeFS.readFileSync(leafCrt, "utf8"),
    leafKeyPem: NodeFS.readFileSync(leafKey, "utf8"),
    caPath: caCrt,
  };
}

describe("Construct peer CA trust store", () => {
  let tmpDir: string;
  let vmA: ReturnType<typeof makeTestCerts>;
  let vmB: ReturnType<typeof makeTestCerts>;

  beforeAll(() => {
    tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-peer-ca-server-"));
    vmA = makeTestCerts(tmpDir, "vm-a");
    vmB = makeTestCerts(tmpDir, "vm-b");
  });

  afterAll(() => {
    NodeFS.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("accepts a CA certificate and rejects non-CA leaves, bundles, expired and invalid PEMs", () => {
    const valid = validateTrustAnchorPem(vmA.caPem);
    expect(valid.fingerprint256.length).toBeGreaterThan(10);
    expect(valid.pem).toContain("-----BEGIN CERTIFICATE-----");

    // Non-CA leaf signed by vmA's CA must be rejected.
    expect(() => validateTrustAnchorPem(vmA.leafPem)).toThrow(/CA or self-signed/i);
    // Concatenated bundle in a single entry must be rejected.
    expect(() => validateTrustAnchorPem(`${vmA.caPem}\n${vmB.caPem}`)).toThrow(/single PEM/i);
    // Expired cert (nowMs far in the future) must be rejected.
    expect(() => validateTrustAnchorPem(vmA.caPem, Date.now() + 365 * 24 * 60 * 60 * 1000)).toThrow(
      /expired/i,
    );
    // Malformed PEM must be rejected.
    expect(() => validateTrustAnchorPem("not a cert")).toThrow();
  });

  it("persists trusted CAs atomically, deduplicates, serializes concurrent calls, and reloads on startup", async () => {
    const baseDir = NodePath.join(tmpDir, "state-1");
    let installed = [NodeTls.rootCertificates[0]!];
    const fakeTls = {
      getCACertificates: () => installed,
      setDefaultCACertificates: (certs: ReadonlyArray<string>) => {
        installed = [...certs];
      },
    };

    // Concurrent calls for vmA and vmB must both survive serialization.
    const [r1, r2] = await Promise.all([
      Effect.runPromise(trustConstructPeerCa(baseDir, [vmA.caPem], { tls: fakeTls })),
      Effect.runPromise(trustConstructPeerCa(baseDir, [vmB.caPem], { tls: fakeTls })),
    ]);
    expect(r1.added).toBe(1);
    expect(r2.added).toBe(1);
    expect(Math.max(r1.total, r2.total)).toBe(2);
    expect(installed.length).toBe(3);

    // Repeating an already-trusted CA is a no-op.
    const dup = await Effect.runPromise(trustConstructPeerCa(baseDir, [vmA.caPem], { tls: fakeTls }));
    expect(dup).toEqual({ added: 0, total: 2 });

    // Simulated server restart: fresh default CA list loads both persisted CAs.
    installed = [NodeTls.rootCertificates[0]!];
    const loaded = await loadPersistedConstructPeerCas(baseDir, { tls: fakeTls });
    expect(loaded).toBe(2);
    expect(installed.length).toBe(3);

    // Persisted file parses cleanly.
    const parsed = parsePersistedPeerCas(NodeFS.readFileSync(peerCaBundlePath(baseDir), "utf8"));
    expect(parsed.length).toBe(2);
  });

  it("preserves non-enumerable OpenSSL root stores when getCACertificates returns empty", () => {
    let called = false;
    const added = installPeerCasInProcess([vmA.caPem], {
      getCACertificates: () => [],
      setDefaultCACertificates: () => {
        called = true;
      },
    });
    expect(added).toBe(0);
    expect(called).toBe(false);
  });

  it("rejects calls with more than 8 certificates", async () => {
    const baseDir = NodePath.join(tmpDir, "state-too-many");
    const many = Array.from({ length: 9 }, () => vmA.caPem);
    const exit = await Effect.runPromiseExit(trustConstructPeerCa(baseDir, many));
    expect(exit._tag).toBe("Failure");
  });

  it("makes outbound fetch immediately trust a peer signed by the newly trusted CA", async () => {
    const baseDir = NodePath.join(tmpDir, "state-live");
    const original = NodeTls.getCACertificates("default");
    const server = NodeHttps.createServer(
      { key: vmB.leafKeyPem, cert: vmB.leafPem },
      (_req, res) => {
        res.writeHead(200);
        res.end("peer-ok");
      },
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("expected tcp address");
    const url = `https://127.0.0.1:${address.port}/`;

    try {
      await expect(fetch(url)).rejects.toThrow();
      const result = await Effect.runPromise(trustConstructPeerCa(baseDir, [vmB.caPem]));
      expect(result).toEqual({ added: 1, total: 1 });
      const response = await fetch(url);
      expect(response.status).toBe(200);
      expect(await response.text()).toBe("peer-ok");
    } finally {
      NodeTls.setDefaultCACertificates(original);
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("reads the VM's local Construct CA file when present and returns null otherwise", () => {
    expect(readConstructLocalCaSync({ path: vmA.caPath }).certificate).toContain(
      "-----BEGIN CERTIFICATE-----",
    );
    expect(
      readConstructLocalCaSync({ path: NodePath.join(tmpDir, "missing.crt") }).certificate,
    ).toBeNull();
  });
});
