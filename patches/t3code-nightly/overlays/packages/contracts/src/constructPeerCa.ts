import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";

/**
 * How the Desktop app resolved custom root CA certificates for a peer link target:
 * - `trusted`: at least one HTTPS URL verified against a non-bundled CA trusted by this PC.
 * - `public`: every reachable HTTPS URL verified against standard public (bundled) CAs,
 *   with no certificate failures on any other URL.
 * - `unresolved`: no custom CA was verified (unreachable, untrusted, or non-HTTPS).
 */
export const ConstructPeerCaResolveStatus = Schema.Literals([
  "trusted",
  "public",
  "unresolved",
]);
export type ConstructPeerCaResolveStatus = typeof ConstructPeerCaResolveStatus.Type;

export const ConstructPeerCaResolveResult = Schema.Struct({
  status: ConstructPeerCaResolveStatus,
  certificates: Schema.Array(Schema.String),
});
export type ConstructPeerCaResolveResult = typeof ConstructPeerCaResolveResult.Type;

export const ConstructTrustPeerCaInput = Schema.Struct({
  /** PEM-encoded root CA (or self-signed) certificates to trust for outbound peer links. */
  certificates: Schema.Array(TrimmedNonEmptyString),
});
export type ConstructTrustPeerCaInput = typeof ConstructTrustPeerCaInput.Type;

export const ConstructTrustPeerCaResult = Schema.Struct({
  added: Schema.Number,
  total: Schema.Number,
});
export type ConstructTrustPeerCaResult = typeof ConstructTrustPeerCaResult.Type;

export const ConstructLocalCaResult = Schema.Struct({
  /** This VM's own Construct T3 HTTPS root CA (`/etc/construct/t3code-ca.crt`), or null. */
  certificate: Schema.NullOr(Schema.String),
});
export type ConstructLocalCaResult = typeof ConstructLocalCaResult.Type;

export class ConstructPeerCaError extends Schema.TaggedError<ConstructPeerCaError>()(
  "ConstructPeerCaError",
  { message: Schema.String },
) {}
