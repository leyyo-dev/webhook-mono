import { createHash } from 'node:crypto';
import { DeveloperError } from '@leyyo/core';
import { WebhookSignatureInvalidError } from './errors/webhook-signature-invalid.error.ts';
import { WebhookTimestampStaleError } from './errors/webhook-timestamp-stale.error.ts';
import { webhookHeaderReader } from './webhook-header-reader.ts';
import { webhookHmac } from './webhook-hmac.ts';
import type { WebhookScheme } from './webhook-scheme.ts';
import {
  WEBHOOK_TOLERANCE_MS,
  webhookSignature,
  type WebhookHeaderSource,
} from './webhook-signature.ts';

/** A scheme that signs the body alone: its header, the prefix of its value, the id header. */
interface PlainScheme {
  readonly header: string;
  readonly prefix: string;
  readonly encoding: 'hex' | 'base64';
  readonly idHeader: string;
}

/** What `webhookSchemes.verify` checks. */
export interface WebhookSchemeInput {
  /** How the sender signs. */
  readonly scheme: WebhookScheme;
  /** The raw body as it arrived: the exact bytes or text, never a parsed and serialized object. */
  readonly body: string | Uint8Array;
  readonly headers: WebhookHeaderSource;
  /**
   * The secrets the sender may sign with; two during a rotation, any of them may match. For
   * `standard` as `webhookSignature.verify` takes them (`whsec_`, `whpk_`); for the others the
   * signing secret exactly as the provider shows it (Stripe's `whsec_...` included), used as text.
   */
  readonly secrets: readonly string[];
  /** The id of the endpoint, for `standard` with a public key (`v2a`); see `webhookSignature`. */
  readonly endpointId?: string;
  /**
   * The address the sender called, for `qstash`: the `sub` claim of its signature must equal it,
   * so a message meant for another address is refused. Not checked when left out.
   */
  readonly url?: string;
  /**
   * How far a signed timestamp may be from now, either way; `WEBHOOK_TOLERANCE_MS` (5 minutes) by
   * default. `standard`, `stripe` and `slack` sign a timestamp; `qstash` checks the `exp` and
   * `nbf` claims of its token against it.
   */
  readonly toleranceMs?: number;
  /** Now, in epoch milliseconds; for tests. */
  readonly nowMs?: number;
}

/** A webhook that passed `webhookSchemes.verify`. */
export interface VerifiedSchemeWebhook {
  /**
   * The id of the message as the sender names it, when the scheme sends one in a header:
   * `webhook-id` (`standard`), `X-GitHub-Delivery` (`github`), `X-Shopify-Webhook-Id`
   * (`shopify`), `Upstash-Message-Id` (`qstash`). Only `webhook-id` is signed: the others are for
   * logs and support, never to drop a repeat by (a replay may change them); use `key`.
   */
  readonly id?: string;
  /**
   * What a receiver drops a repeat by: a value the signature fixes, so a replay with changed
   * headers keeps it. `standard`: `webhook-id` (signed, the same on every try). `qstash`: the
   * `jti` claim of the signed token. `github`, `shopify`, `stripe`, `slack`: the SHA-256 (hex) of
   * the signature that matched; GitHub and Shopify sign the body alone, so two deliveries of the
   * same body share it, and Stripe and Slack sign a timestamp, so each try of theirs has its own.
   */
  readonly key: string;
  /**
   * When the same call stops passing `verify`, in epoch milliseconds: its signed time plus the
   * tolerance (`stripe`, `slack`: the timestamp; `qstash`: the `exp` claim). A receiver need not
   * keep `key` longer. Not given when nothing signed bounds it (`standard`, `github`, `shopify`).
   */
  readonly keyUntilMs?: number;
  /**
   * The signed timestamp in Unix seconds: `standard`, `stripe` and `slack`; for `qstash` the `iat`
   * claim of its token, when it has one.
   */
  readonly timestampS?: number;
}

/**
 * Verifies received webhooks by the scheme of their sender, over the raw body: the Standard
 * Webhooks spec through `webhookSignature.verify`, and the own schemes of Stripe
 * (`Stripe-Signature: t=...,v1=<hex>` over `{t}.{body}`), GitHub
 * (`X-Hub-Signature-256: sha256=<hex>` over the body), Slack (`X-Slack-Signature: v0=<hex>` over
 * `v0:{X-Slack-Request-Timestamp}:{body}`) and Shopify (`X-Shopify-Hmac-Sha256: <base64>` over the
 * body), each an HMAC-SHA256 compared in constant time. Throws `WebhookHeaderAbsentError` for a
 * missing header, `WebhookTimestampStaleError` for a signed timestamp out of the tolerance and
 * `WebhookSignatureInvalidError` when no signature matches (all 401).
 * @see https://www.standardwebhooks.com
 * @see RFC 2104
 */
export interface WebhookSchemes {
  /**
   * Checks a received call by its scheme.
   * @throws {DeveloperError} `leyyo.webhook.no-secret` without a secret,
   * `leyyo.webhook.unknown-scheme` for another scheme, and those of `webhookSignature.verify`.
   */
  verify(input: WebhookSchemeInput): VerifiedSchemeWebhook;
}

class WebhookSchemesImpl implements WebhookSchemes {
  verify(input: WebhookSchemeInput): VerifiedSchemeWebhook {
    switch (input.scheme) {
      case 'standard': {
        const verified = webhookSignature.verify(input);
        return { ...verified, key: verified.id };
      }
      case 'stripe':
        return this._stripe(input);
      case 'github':
        return this._plain(input, {
          header: 'X-Hub-Signature-256',
          prefix: 'sha256=',
          encoding: 'hex',
          idHeader: 'X-GitHub-Delivery',
        });
      case 'slack':
        return this._slack(input);
      case 'shopify':
        return this._plain(input, {
          header: 'X-Shopify-Hmac-Sha256',
          prefix: '',
          encoding: 'base64',
          idHeader: 'X-Shopify-Webhook-Id',
        });
      case 'qstash':
        return this._qstash(input);
      default:
        throw new DeveloperError(
          'leyyo.webhook.unknown-scheme',
          `There is no webhook scheme ${String(input.scheme)}`,
          {
            scheme: input.scheme,
            fix: "One of 'standard', 'stripe', 'github', 'slack', 'shopify', 'qstash'.",
          },
        );
    }
  }

  /** `Stripe-Signature: t=<seconds>,v1=<hex>[,v1=<hex>]` over `{t}.{body}`. */
  private _stripe(input: WebhookSchemeInput): VerifiedSchemeWebhook {
    const secrets = this._secretsOf(input);
    const header = webhookHeaderReader.get(input.headers, 'Stripe-Signature');
    const pairs = header.split(',').map((p) => {
      const at = p.indexOf('=');
      return at < 0 ? ['', ''] : [p.slice(0, at).trim(), p.slice(at + 1).trim()];
    });
    const timestamp = pairs.find(([k]) => k === 't')?.[1];
    const given = pairs.flatMap(([k, v]) => (k === 'v1' && v !== undefined ? [v] : []));
    const timestampS = this._fresh(input, timestamp);
    const data = this._joined(`${String(timestampS)}.`, input.body);
    const matched = this._match(secrets, given, (s) => webhookHmac.hmac('sha256', s, data, 'hex'));
    return { timestampS, key: this._keyOf(matched), keyUntilMs: this._until(input, timestampS) };
  }

  /** `X-Slack-Signature: v0=<hex>` over `v0:{X-Slack-Request-Timestamp}:{body}`. */
  private _slack(input: WebhookSchemeInput): VerifiedSchemeWebhook {
    const secrets = this._secretsOf(input);
    const signature = webhookHeaderReader.get(input.headers, 'X-Slack-Signature');
    const timestamp = webhookHeaderReader.get(input.headers, 'X-Slack-Request-Timestamp');
    const timestampS = this._fresh(input, timestamp);
    const data = this._joined(`v0:${String(timestampS)}:`, input.body);
    const given = signature.startsWith('v0=') ? [signature.slice(3)] : [];
    const matched = this._match(secrets, given, (s) => webhookHmac.hmac('sha256', s, data, 'hex'));
    return { timestampS, key: this._keyOf(matched), keyUntilMs: this._until(input, timestampS) };
  }

  /** A scheme that signs the body alone, in one header with a prefix, its id in another. */
  private _plain(
    input: WebhookSchemeInput,
    { header, prefix, encoding, idHeader }: PlainScheme,
  ): VerifiedSchemeWebhook {
    const secrets = this._secretsOf(input);
    const signature = webhookHeaderReader.get(input.headers, header);
    const given = signature.startsWith(prefix) ? [signature.slice(prefix.length)] : [];
    const matched = this._match(secrets, given, (s) =>
      webhookHmac.hmac('sha256', s, input.body, encoding),
    );
    const id = webhookHeaderReader.find(input.headers, idHeader);
    return { ...(id === undefined ? {} : { id }), key: this._keyOf(matched) };
  }

  /**
   * `Upstash-Signature`: a JWT (HS256) under the current or the next signing key, with `iss`
   * `Upstash`, `sub` the address called (checked against `url` when given), `exp` and `nbf` within
   * the tolerance, and `body` the base64url SHA-256 of the body. Its key is the signed `jti` claim
   * (the hash of the token's signature when it has none), kept until `exp`; its id is
   * `Upstash-Message-Id`, outside the token.
   * @see https://upstash.com/docs/qstash/howto/signature
   */
  private _qstash(input: WebhookSchemeInput): VerifiedSchemeWebhook {
    const secrets = this._secretsOf(input);
    const token = webhookHeaderReader.get(input.headers, 'Upstash-Signature');
    const parts = token.split('.');
    const [head, payload, signature] = parts;
    if (
      parts.length !== 3 ||
      head === undefined ||
      payload === undefined ||
      signature === undefined
    ) {
      throw new WebhookSignatureInvalidError();
    }
    const matched = this._match(secrets, [signature], (s) =>
      webhookHmac
        .hmac('sha256', s, `${head}.${payload}`, 'base64')
        .replace(/=+$/, '')
        .replaceAll('+', '-')
        .replaceAll('/', '_'),
    );
    let claims: Record<string, unknown>;
    try {
      claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Record<
        string,
        unknown
      >;
    } catch {
      throw new WebhookSignatureInvalidError();
    }
    const toleranceS = (input.toleranceMs ?? WEBHOOK_TOLERANCE_MS) / 1000;
    const nowS = (input.nowMs ?? Date.now()) / 1000;
    const exp = claims['exp'];
    const nbf = claims['nbf'];
    if (
      typeof exp !== 'number' ||
      nowS > exp + toleranceS ||
      (typeof nbf === 'number' && nowS < nbf - toleranceS)
    ) {
      throw new WebhookTimestampStaleError({ timestamp: exp, toleranceMs: toleranceS * 1000 });
    }
    const digest = createHash('sha256')
      .update(typeof input.body === 'string' ? Buffer.from(input.body, 'utf8') : input.body)
      .digest('base64url');
    const claimed =
      typeof claims['body'] === 'string' ? claims['body'].replace(/=+$/, '') : undefined;
    if (
      claims['iss'] !== 'Upstash' ||
      (input.url !== undefined && claims['sub'] !== input.url) ||
      !webhookHmac.isEqual(digest, claimed)
    ) {
      throw new WebhookSignatureInvalidError();
    }
    const id = webhookHeaderReader.find(input.headers, 'Upstash-Message-Id');
    const iat = claims['iat'];
    const jti = claims['jti'];
    return {
      ...(id === undefined ? {} : { id }),
      ...(typeof iat === 'number' ? { timestampS: iat } : {}),
      key: typeof jti === 'string' && jti !== '' ? jti : this._keyOf(matched),
      keyUntilMs: this._until(input, exp),
    };
  }

  /** The secrets of a provider scheme; a developer error for none. */
  private _secretsOf(input: WebhookSchemeInput): readonly string[] {
    const secrets = input.secrets.filter((s) => s !== '');
    if (secrets.length === 0) {
      throw new DeveloperError('leyyo.webhook.no-secret', 'A webhook needs at least one secret', {
        scheme: input.scheme,
      });
    }
    return secrets;
  }

  /** The seconds of a signed timestamp within the tolerance; `WebhookTimestampStaleError` else. */
  private _fresh(input: WebhookSchemeInput, timestamp: string | undefined): number {
    const toleranceMs = input.toleranceMs ?? WEBHOOK_TOLERANCE_MS;
    if (timestamp === undefined || !webhookHmac.isFresh(timestamp, toleranceMs, input.nowMs)) {
      throw new WebhookTimestampStaleError({ timestamp, toleranceMs });
    }
    return Number(timestamp);
  }

  /**
   * The signature, as computed here, that a given one equals under one of the secrets;
   * `WebhookSignatureInvalidError` when none does. The computed one, never the given text, so a
   * key made from it cannot be changed by writing the same signature another way.
   */
  private _match(
    secrets: readonly string[],
    given: readonly string[],
    expectedOf: (secret: string) => string,
  ): string {
    const expected = given.length === 0 ? [] : secrets.map(expectedOf);
    const matched = expected.find((e) => given.some((g) => webhookHmac.isEqual(e, g)));
    if (matched === undefined) {
      throw new WebhookSignatureInvalidError();
    }
    return matched;
  }

  /** The key of a call by the signature that matched: its SHA-256, in hex. */
  private _keyOf(signature: string): string {
    return createHash('sha256').update(signature, 'utf8').digest('hex');
  }

  /** When a call signed at `signedS` stops passing: that time plus the tolerance, in ms. */
  private _until(input: WebhookSchemeInput, signedS: number): number {
    return signedS * 1000 + (input.toleranceMs ?? WEBHOOK_TOLERANCE_MS);
  }

  /** A text prefix and the body, as bytes. */
  private _joined(prefix: string, body: string | Uint8Array): Buffer {
    return Buffer.concat([
      Buffer.from(prefix, 'utf8'),
      typeof body === 'string' ? Buffer.from(body, 'utf8') : body,
    ]);
  }
}

/** Verifies received webhooks by the scheme of their sender. */
export const webhookSchemes: WebhookSchemes = new WebhookSchemesImpl();
