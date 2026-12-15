// oxlint-disable-next-line effecttsgo/node-builtin-import -- JWT ES256 verification uses Node's JWK import.
import * as NodeCrypto from "node:crypto";

import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Layer from "effect/Layer";
import * as Context from "effect/Context";
import * as Ref from "effect/Ref";

const CLOCK_SKEW_SECONDS = 60;
const JWKS_TTL_MS = 60_000;

export const POMERIUM_ASSERTION_HEADER = "x-pomerium-jwt-assertion";

export type PomeriumTrustConfig =
  | { readonly enabled: false }
  | {
      readonly enabled: true;
      readonly jwksUrl: string;
      readonly issuer: string;
      readonly audience: string;
    };

export type AssertionReason =
  | "missing"
  | "malformed"
  | "signature"
  | "expired"
  | "audience"
  | "issuer";

export type AssertionResult =
  | { readonly ok: true; readonly subject: string; readonly email: string }
  | { readonly ok: false; readonly reason: AssertionReason };

export interface PomeriumJwk {
  readonly kty?: string;
  readonly crv?: string;
  readonly x?: string;
  readonly y?: string;
  readonly kid?: string;
  readonly alg?: string;
  readonly use?: string;
}

export function readPomeriumTrustConfig(
  env: Readonly<Record<string, string | undefined>>,
): PomeriumTrustConfig {
  if (env.T3CODE_POMERIUM_TRUST !== "true") return { enabled: false };
  const jwksUrl = env.T3CODE_POMERIUM_JWKS_URL?.trim() ?? "";
  const issuer = env.T3CODE_POMERIUM_JWT_ISSUER?.trim() ?? "";
  const audience = env.T3CODE_POMERIUM_JWT_AUDIENCE?.trim() ?? "";
  if (jwksUrl.length === 0 || issuer.length === 0 || audience.length === 0) {
    throw new Error(
      "T3CODE_POMERIUM_TRUST=true requires T3CODE_POMERIUM_JWKS_URL, T3CODE_POMERIUM_JWT_ISSUER, and T3CODE_POMERIUM_JWT_AUDIENCE",
    );
  }
  return { enabled: true, jwksUrl, issuer, audience };
}

const decodeBase64Url = (value: string): Buffer | undefined => {
  try {
    return Buffer.from(value, "base64url");
  } catch {
    return undefined;
  }
};

const parseJson = (bytes: Buffer): unknown => {
  try {
    return JSON.parse(bytes.toString("utf8")) as unknown;
  } catch {
    return undefined;
  }
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const audienceMatches = (aud: unknown, expected: string): boolean => {
  if (typeof aud === "string") return aud === expected;
  return Array.isArray(aud) && aud.some((entry) => entry === expected);
};

export function verifyPomeriumAssertion(input: {
  readonly token: string | undefined;
  readonly keys: ReadonlyArray<PomeriumJwk>;
  readonly issuer: string;
  readonly audience: string;
  readonly nowSeconds: number;
}): AssertionResult {
  const token = input.token?.trim() ?? "";
  if (token.length === 0) return { ok: false, reason: "missing" };
  const parts = token.split(".");
  if (parts.length !== 3) return { ok: false, reason: "malformed" };
  const [encodedHeader, encodedPayload, encodedSignature] = parts;
  if (!encodedHeader || !encodedPayload || !encodedSignature) {
    return { ok: false, reason: "malformed" };
  }
  const headerBytes = decodeBase64Url(encodedHeader);
  const payloadBytes = decodeBase64Url(encodedPayload);
  const signature = decodeBase64Url(encodedSignature);
  if (!headerBytes || !payloadBytes || !signature) return { ok: false, reason: "malformed" };
  const header = parseJson(headerBytes);
  const payload = parseJson(payloadBytes);
  if (!isRecord(header) || !isRecord(payload)) return { ok: false, reason: "malformed" };
  if (header.alg !== "ES256") return { ok: false, reason: "signature" };

  const signingInput = Buffer.from(`${encodedHeader}.${encodedPayload}`);
  const kid = typeof header.kid === "string" ? header.kid : undefined;
  const candidates = input.keys.filter(
    (key) => key.kty === "EC" && key.crv === "P-256" && (kid === undefined || key.kid === kid),
  );
  const signed = candidates.some((jwk) => {
    try {
      const key = NodeCrypto.createPublicKey({ key: jwk as NodeCrypto.JsonWebKey, format: "jwk" });
      return NodeCrypto.verify(
        "sha256",
        signingInput,
        { key, dsaEncoding: "ieee-p1363" },
        signature,
      );
    } catch {
      return false;
    }
  });
  if (!signed) return { ok: false, reason: "signature" };

  if (payload.iss !== input.issuer) return { ok: false, reason: "issuer" };
  if (!audienceMatches(payload.aud, input.audience)) return { ok: false, reason: "audience" };
  if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp)) {
    return { ok: false, reason: "malformed" };
  }
  if (input.nowSeconds > payload.exp + CLOCK_SKEW_SECONDS) return { ok: false, reason: "expired" };
  if (typeof payload.sub !== "string" || payload.sub.length === 0) {
    return { ok: false, reason: "malformed" };
  }
  if (typeof payload.email !== "string" || payload.email.length === 0) {
    return { ok: false, reason: "malformed" };
  }
  return { ok: true, subject: payload.sub, email: payload.email };
}

class PomeriumTrustStartupError extends Schema.TaggedError<PomeriumTrustStartupError>()(
  "PomeriumTrustStartupError",
  { message: Schema.String },
) {}

const parseJwks = (body: unknown): ReadonlyArray<PomeriumJwk> | undefined => {
  if (!isRecord(body) || !Array.isArray(body.keys)) return undefined;
  return body.keys.filter(isRecord) as ReadonlyArray<PomeriumJwk>;
};

export class PomeriumTrust extends Context.Service<
  PomeriumTrust,
  {
    readonly config: PomeriumTrustConfig;
    readonly authenticate: (token: string | undefined) => Effect.Effect<AssertionResult>;
  }
>()("t3/auth/PomeriumTrust") {
  static readonly layer = Layer.effect(
    PomeriumTrust,
    Effect.gen(function* () {
      const config = yield* Effect.try({
        try: () => readPomeriumTrustConfig(process.env),
        catch: (cause) =>
          new PomeriumTrustStartupError({
            message: cause instanceof Error ? cause.message : "Pomerium trust config is invalid",
          }),
      });
      const cache = yield* Ref.make<{
        readonly at: number;
        readonly keys: ReadonlyArray<PomeriumJwk>;
      } | null>(null);
      const loadKeys = Effect.fn("PomeriumTrust.loadKeys")(function* () {
        if (!config.enabled) return [] as ReadonlyArray<PomeriumJwk>;
        const cached = yield* Ref.get(cache);
        const now = yield* Clock.currentTimeMillis;
        if (cached && now - cached.at < JWKS_TTL_MS) return cached.keys;
        const keys = yield* Effect.tryPromise({
          try: async () => {
            // oxlint-disable-next-line effecttsgo/global-fetch-in-effect -- JWKS uses the process CA from NODE_EXTRA_CA_CERTS.
            const response = await fetch(config.jwksUrl);
            if (!response.ok) throw new Error(`JWKS responded ${response.status}`);
            const parsed = parseJwks(await response.json());
            if (!parsed || parsed.length === 0) throw new Error("JWKS did not include a key");
            return parsed;
          },
          catch: (cause) =>
            new PomeriumTrustStartupError({
              message: cause instanceof Error ? cause.message : "JWKS fetch failed",
            }),
        }).pipe(Effect.orElseSucceed(() => undefined));
        if (!keys) return cached?.keys;
        yield* Ref.set(cache, { at: now, keys });
        return keys;
      });
      const authenticate = Effect.fn("PomeriumTrust.authenticate")(function* (
        token: string | undefined,
      ) {
        if (!config.enabled) return { ok: false, reason: "missing" } as const;
        if ((token?.trim() ?? "").length === 0) return { ok: false, reason: "missing" } as const;
        const keys = yield* loadKeys();
        if (!keys || keys.length === 0) return { ok: false, reason: "signature" } as const;
        const now = yield* Clock.currentTimeMillis;
        return verifyPomeriumAssertion({
          token,
          keys,
          issuer: config.issuer,
          audience: config.audience,
          nowSeconds: Math.floor(now / 1000),
        });
      });
      return { config, authenticate };
    }),
  );
}
