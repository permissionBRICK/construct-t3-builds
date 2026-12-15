// @effect-diagnostics nodeBuiltinImport:off - spins up disposable loopback HTTPS servers with
// freshly generated test CAs to verify Desktop peer-CA extraction.
import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttps from "node:https";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  combineProbeOutcomes,
  readConstructT3CaFiles,
  resolveConstructPeerCa,
} from "./ConstructPeerCa.ts";

function makeServerCert(dir: string, name: string) {
  const caKey = NodePath.join(dir, `${name}-ca.key`);
  const caCrt = NodePath.join(dir, `${name}-ca.crt`);
  const leafKey = NodePath.join(dir, `${name}-leaf.key`);
  const leafCsr = NodePath.join(dir, `${name}-leaf.csr`);
  const leafCrt = NodePath.join(dir, `${name}-leaf.crt`);
  const extFile = NodePath.join(dir, `${name}-ext.cnf`);

  NodeChildProcess.execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-keyout",
      caKey,
      "-out",
      caCrt,
      "-days",
      "2",
      "-nodes",
      "-subj",
      `/CN=Construct Local CA (${name})`,
      "-addext",
      "basicConstraints=critical,CA:TRUE",
    ],
    { stdio: "ignore" },
  );

  NodeChildProcess.execFileSync(
    "openssl",
    [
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
    ],
    { stdio: "ignore" },
  );

  NodeFS.writeFileSync(extFile, "subjectAltName=IP:127.0.0.1\nbasicConstraints=CA:FALSE\n");
  NodeChildProcess.execFileSync(
    "openssl",
    [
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
      "2",
      "-extfile",
      extFile,
    ],
    { stdio: "ignore" },
  );

  return {
    caPem: NodeFS.readFileSync(caCrt, "utf8"),
    caFingerprint: new NodeCrypto.X509Certificate(NodeFS.readFileSync(caCrt, "utf8")).fingerprint256,
    leafPem: NodeFS.readFileSync(leafCrt, "utf8"),
    leafKeyPem: NodeFS.readFileSync(leafKey, "utf8"),
  };
}

async function startLeafOnlyServer(cert: { readonly leafKeyPem: string; readonly leafPem: string }) {
  // Send ONLY the leaf certificate, matching Construct's nginx TLS configuration.
  const server = NodeHttps.createServer(
    { key: cert.leafKeyPem, cert: cert.leafPem },
    (_req, res) => {
      res.writeHead(200);
      res.end("ok");
    },
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("expected tcp address");
  return {
    url: `https://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe("ConstructPeerCa (Desktop)", () => {
  let tmpDir: string;
  let customVm: ReturnType<typeof makeServerCert>;
  let publicSrv: ReturnType<typeof makeServerCert>;
  let untrustedSrv: ReturnType<typeof makeServerCert>;
  let customServer: Awaited<ReturnType<typeof startLeafOnlyServer>>;
  let publicServer: Awaited<ReturnType<typeof startLeafOnlyServer>>;
  let untrustedServer: Awaited<ReturnType<typeof startLeafOnlyServer>>;

  beforeAll(async () => {
    tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-peer-ca-desktop-"));
    customVm = makeServerCert(tmpDir, "vm-host2");
    publicSrv = makeServerCert(tmpDir, "public-ca");
    untrustedSrv = makeServerCert(tmpDir, "untrusted");
    customServer = await startLeafOnlyServer(customVm);
    publicServer = await startLeafOnlyServer(publicSrv);
    untrustedServer = await startLeafOnlyServer(untrustedSrv);
  });

  afterAll(async () => {
    await Promise.all([customServer.close(), publicServer.close(), untrustedServer.close()]);
    NodeFS.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("extracts the custom root CA when the server leaf verifies against the system CA store", async () => {
    const result = await resolveConstructPeerCa([customServer.url], {
      bundledPems: [publicSrv.caPem],
      systemPems: [customVm.caPem],
      extraPems: [],
      constructCaPems: [],
    });
    expect(result.status).toBe("trusted");
    expect(result.certificates.length).toBe(1);
    expect(new NodeCrypto.X509Certificate(result.certificates[0]!).fingerprint256).toBe(
      customVm.caFingerprint,
    );
  });

  it("extracts the custom root CA from Construct's saved artifacts directory", async () => {
    const localAppData = NodePath.join(tmpDir, "LocalAppData");
    const t3Dir = NodePath.join(localAppData, "The-Construct", "artifacts", "t3code");
    NodeFS.mkdirSync(t3Dir, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(t3Dir, "construct-t3-ca-vm-host2.crt"), customVm.caPem);
    NodeFS.writeFileSync(NodePath.join(t3Dir, "unrelated.crt"), untrustedSrv.caPem);

    expect(readConstructT3CaFiles({ platform: "linux", localAppData }).length).toBe(1);

    const result = await resolveConstructPeerCa([customServer.url], {
      platform: "linux",
      localAppData,
      bundledPems: [publicSrv.caPem],
      systemPems: [],
      extraPems: [],
    });
    expect(result.status).toBe("trusted");
    expect(new NodeCrypto.X509Certificate(result.certificates[0]!).fingerprint256).toBe(
      customVm.caFingerprint,
    );
  });

  it("returns public (no custom CA) when the server verifies against bundled public CAs", async () => {
    const result = await resolveConstructPeerCa([publicServer.url], {
      bundledPems: [publicSrv.caPem],
      systemPems: [customVm.caPem],
      extraPems: [],
      constructCaPems: [],
    });
    expect(result).toEqual({ status: "public", certificates: [] });
  });

  it("rejects untrusted endpoints and returns unresolved without leaking any certificate", async () => {
    const result = await resolveConstructPeerCa([untrustedServer.url], {
      bundledPems: [publicSrv.caPem],
      systemPems: [customVm.caPem],
      extraPems: [],
      constructCaPems: [],
    });
    expect(result).toEqual({ status: "unresolved", certificates: [] });
  });

  it("returns the custom CA even when an alternate URL is public or unreachable", async () => {
    const result = await resolveConstructPeerCa(
      ["http://127.0.0.1:5177", "https://127.0.0.1:1", customServer.url, publicServer.url],
      {
        bundledPems: [publicSrv.caPem],
        systemPems: [customVm.caPem],
        extraPems: [],
        constructCaPems: [],
        timeoutMs: 1_500,
      },
    );
    expect(result.status).toBe("trusted");
    expect(result.certificates.length).toBe(1);
  });

  it("does not return public when another URL failed TLS verification", () => {
    expect(combineProbeOutcomes([{ kind: "cert_error" }, { kind: "public" }])).toEqual({
      status: "unresolved",
      certificates: [],
    });
    expect(combineProbeOutcomes([{ kind: "unreachable" }, { kind: "public" }])).toEqual({
      status: "public",
      certificates: [],
    });
    expect(combineProbeOutcomes([{ kind: "unreachable" }])).toEqual({
      status: "unresolved",
      certificates: [],
    });
  });
});
