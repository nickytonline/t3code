import * as NodeCrypto from "node:crypto";
import { expect, it } from "@effect/vitest";

import {
  readPomeriumTrustConfig,
  verifyPomeriumAssertion,
  type PomeriumJwk,
} from "./PomeriumTrust.ts";

const ISSUER = "t3.localhost.pomerium.io";
const AUDIENCE = "t3.localhost.pomerium.io";

const base64url = (value: Buffer | string) =>
  (typeof value === "string" ? Buffer.from(value) : value).toString("base64url");

const makeKey = () => {
  const { publicKey, privateKey } = NodeCrypto.generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
  });
  const exported = publicKey.export({ format: "jwk" });
  const jwk = { ...exported, kid: "test-key", alg: "ES256", use: "sig" } as PomeriumJwk;
  return { privateKey, jwk };
};

const sign = (
  privateKey: NodeCrypto.KeyObject,
  claims: Record<string, unknown>,
  header: Record<string, unknown> = { alg: "ES256", kid: "test-key", typ: "JWT" },
) => {
  const encodedHeader = base64url(JSON.stringify(header));
  const encodedPayload = base64url(JSON.stringify(claims));
  const input = `${encodedHeader}.${encodedPayload}`;
  const signature = NodeCrypto.sign("sha256", Buffer.from(input), {
    key: privateKey,
    dsaEncoding: "ieee-p1363",
  });
  return `${input}.${base64url(signature)}`;
};

const claimsAt = (now: Date, patch?: Record<string, unknown>) => ({
  iss: ISSUER,
  aud: AUDIENCE,
  sub: "user-1",
  email: "dev@example.com",
  iat: Math.floor(now.getTime() / 1000),
  exp: Math.floor(now.getTime() / 1000) + 300,
  ...patch,
});

it("accepts a signed assertion for the configured issuer and audience", () => {
  const now = new Date("2026-12-14T00:00:00Z");
  const { privateKey, jwk } = makeKey();
  const result = verifyPomeriumAssertion({
    token: sign(privateKey, claimsAt(now)),
    keys: [jwk],
    issuer: ISSUER,
    audience: AUDIENCE,
    now,
  });
  expect(result).toEqual({ ok: true, subject: "user-1", email: "dev@example.com" });
});

it("rejects a missing assertion", () => {
  const { jwk } = makeKey();
  expect(
    verifyPomeriumAssertion({
      token: undefined,
      keys: [jwk],
      issuer: ISSUER,
      audience: AUDIENCE,
      now: new Date(),
    }).ok,
  ).toBe(false);
  expect(
    verifyPomeriumAssertion({
      token: "   ",
      keys: [jwk],
      issuer: ISSUER,
      audience: AUDIENCE,
      now: new Date(),
    }),
  ).toMatchObject({ ok: false, reason: "missing" });
});

it("rejects an expired assertion", () => {
  const now = new Date("2026-12-14T00:00:00Z");
  const { privateKey, jwk } = makeKey();
  const result = verifyPomeriumAssertion({
    token: sign(privateKey, claimsAt(now, { exp: Math.floor(now.getTime() / 1000) - 120 })),
    keys: [jwk],
    issuer: ISSUER,
    audience: AUDIENCE,
    now,
  });
  expect(result).toMatchObject({ ok: false, reason: "expired" });
});

it("rejects the wrong audience", () => {
  const now = new Date("2026-12-14T00:00:00Z");
  const { privateKey, jwk } = makeKey();
  const result = verifyPomeriumAssertion({
    token: sign(privateKey, claimsAt(now, { aud: "other.example" })),
    keys: [jwk],
    issuer: ISSUER,
    audience: AUDIENCE,
    now,
  });
  expect(result).toMatchObject({ ok: false, reason: "audience" });
});

it("rejects a bad signature", () => {
  const now = new Date("2026-12-14T00:00:00Z");
  const { privateKey, jwk } = makeKey();
  const other = makeKey();
  const token = sign(privateKey, claimsAt(now));
  const flipped = `${token.slice(0, -4)}AAAA`;
  expect(
    verifyPomeriumAssertion({
      token: flipped,
      keys: [jwk],
      issuer: ISSUER,
      audience: AUDIENCE,
      now,
    }),
  ).toMatchObject({ ok: false, reason: "signature" });
  expect(
    verifyPomeriumAssertion({
      token: sign(other.privateKey, claimsAt(now)),
      keys: [jwk],
      issuer: ISSUER,
      audience: AUDIENCE,
      now,
    }),
  ).toMatchObject({ ok: false, reason: "signature" });
});

it("stays off unless the operator sets every trust variable", () => {
  expect(readPomeriumTrustConfig({}).enabled).toBe(false);
  expect(readPomeriumTrustConfig({ T3CODE_POMERIUM_TRUST: "false" }).enabled).toBe(false);
  expect(() => readPomeriumTrustConfig({ T3CODE_POMERIUM_TRUST: "true" })).toThrow(
    /T3CODE_POMERIUM_JWKS_URL/,
  );
  expect(
    readPomeriumTrustConfig({
      T3CODE_POMERIUM_TRUST: "true",
      T3CODE_POMERIUM_JWKS_URL: "https://pomerium/.well-known/pomerium/jwks.json",
      T3CODE_POMERIUM_JWT_ISSUER: ISSUER,
      T3CODE_POMERIUM_JWT_AUDIENCE: AUDIENCE,
    }),
  ).toEqual({
    enabled: true,
    jwksUrl: "https://pomerium/.well-known/pomerium/jwks.json",
    issuer: ISSUER,
    audience: AUDIENCE,
  });
});
