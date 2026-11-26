import { createPublicKey, type KeyObject } from 'node:crypto';
import { DeveloperError } from '@leyyo/core';
import { WebhookHeaderAbsentError } from './errors/webhook-header-absent.error.ts';
import { WebhookSignatureInvalidError } from './errors/webhook-signature-invalid.error.ts';
import { WebhookTimestampStaleError } from './errors/webhook-timestamp-stale.error.ts';
import { webhookHmac } from './webhook-hmac.ts';
import { webhookKeyTool, type WebhookKeyPair } from './webhook-key.tool.ts';

/** How far the timestamp of a received webhook may be from now, either way: 5 minutes. */
export const WEBHOOK_TOLERANCE_MS = 300_000;

/** The version of the symmetric signature: HMAC-SHA256. */
const SYMMETRIC = 'v1';
/** The version of the asymmetric signature: ed25519 over a SHA-256 with the endpoint id. */
const ASYMMETRIC = 'v2a';

export type { WebhookKeyPair } from './webhook-key.tool.ts';

/** The headers of a signed webhook, by the Standard Webhooks spec. */
export interface WebhookHeaders {
  /** The id of the message; the same on every try, so a receiver drops repeats by it. */
  readonly 'webhook-id': string;
  /** Unix seconds of this try. */
  readonly 'webhook-timestamp': string;
  /** `v1,<base64>` and `v2a,<base64>`, one per secret or key, separated by a space. */
  readonly 'webhook-signature': string;
}

/** What `sign` signs. */
export interface WebhookSignInput {
  /** The id of the message. */
  readonly id: string;
  /** Unix seconds of this try; now when not given. */
  readonly timestampS?: number;
  /** The body exactly as it is sent. */
  readonly body: string | Uint8Array;
  /**
   * The secrets (`whsec_`, a `v1` signature each) and secret keys (`whsk_`, a `v2a` signature
   * each); two of a kind during a rotation.
   */
  readonly secrets: readonly string[];
  /**
   * The id of the endpoint, which `v2a` signs too; required with a secret key. The receiver gets
   * it with the public key, never from the call. It holds no `.`.
   */
  readonly endpointId?: string;
}

/**
 * The headers of a received call: a plain object as Node.js gives it (`req.headers`), names in any
 * case. A header given twice counts by its first value.
 */
export type WebhookHeaderSource =
  WebhookHeaders | Readonly<Record<string, string | readonly string[] | undefined>>;

/** What `verify` checks. */
export interface WebhookVerifyInput {
  /** The raw body as it arrived: the exact bytes or text, never a parsed and serialized object. */
  readonly body: string | Uint8Array;
  readonly headers: WebhookHeaderSource;
  /**
   * What the sender may sign with: secrets (`whsec_`) for `v1`, public keys (`whpk_`) for `v2a`;
   * any of them may match.
   */
  readonly secrets: readonly string[];
  /**
   * The id of the endpoint the sender gave with its public key; required with a public key. Never
   * take it from the call.
   */
  readonly endpointId?: string;
  /** How far the timestamp may be from now, either way; `WEBHOOK_TOLERANCE_MS` by default. */
  readonly toleranceMs?: number;
  /** Now, in epoch milliseconds; for tests. */
  readonly nowMs?: number;
}

/** A webhook that passed `verify`. */
export interface VerifiedWebhook {
  /** `webhook-id`: keep it for a while to drop a repeat of the same message. */
  readonly id: string;
  readonly timestampS: number;
}

/**
 * Signs and verifies webhooks by the Standard Webhooks spec: `v1`, an HMAC-SHA256 of
 * `{id}.{timestamp}.{body}` with a secret (`whsec_`), and `v2a`, an ed25519 signature of the
 * SHA-256 of `{endpointId}.{id}.{timestamp}.{body}` with a key pair (`whsk_` / `whpk_`). Any
 * receiver using a library of the spec (Svix, Resend, ...) checks what `sign` gives, and `verify`
 * checks what they send.
 * @see https://www.standardwebhooks.com
 */
export interface WebhookSignature {
  /** A new secret: `whsec_` and 32 random bytes in base64. */
  createSecret(): string;
  /** A new ed25519 key pair: `whsk_` to sign, `whpk_` for the receivers. */
  createKeyPair(): WebhookKeyPair;
  /** The public key (`whpk_`) of a secret key (`whsk_`). */
  publicKeyOf(secretKey: string): string;
  /**
   * The three headers of a call: a `v1` signature per secret and a `v2a` signature per secret key.
   * A developer error when there is no secret, one cannot be read or is a public key, the id is
   * empty, the timestamp is no whole number of seconds, or a secret key comes without a valid
   * `endpointId`.
   */
  sign(input: WebhookSignInput): WebhookHeaders;
  /**
   * Checks a received call: its headers are there (`WebhookHeaderAbsentError`), its timestamp is
   * within the tolerance (`WebhookTimestampStaleError`) and one of its signatures holds under one
   * of the secrets or public keys (`WebhookSignatureInvalidError`): `v1` entries for secrets,
   * compared in constant time, `v2a` entries for public keys; other versions are skipped. A
   * developer error when a secret cannot be read, or a public key comes without a valid
   * `endpointId`.
   */
  verify(input: WebhookVerifyInput): VerifiedWebhook;
}

class WebhookSignatureImpl implements WebhookSignature {
  createSecret(): string {
    return webhookKeyTool.createSecret();
  }

  createKeyPair(): WebhookKeyPair {
    return webhookKeyTool.createKeyPair();
  }

  publicKeyOf(secretKey: string): string {
    return webhookKeyTool.publicKeyOf(secretKey);
  }

  sign(input: WebhookSignInput): WebhookHeaders {
    const keys = webhookKeyTool.keysOf(input.secrets);
    if (input.id === '') {
      throw new DeveloperError('leyyo.webhook.sign.empty-id', 'A webhook needs a message id');
    }
    const timestampS = input.timestampS ?? Math.floor(Date.now() / 1000);
    if (!Number.isSafeInteger(timestampS) || timestampS < 0) {
      throw new DeveloperError(
        'leyyo.webhook.sign.invalid-timestamp',
        'The timestamp of a webhook is whole seconds',
        { timestampS },
      );
    }
    const timestamp = String(timestampS);
    let digest: Buffer | undefined;
    const signatures = keys.map((k, index) => {
      if (k.kind === 'hmac') {
        return `${SYMMETRIC},${webhookKeyTool.hmacOf(k.bytes, input.id, timestamp, input.body)}`;
      }
      if (k.kind === 'public-key') {
        throw new DeveloperError(
          'leyyo.webhook.sign.public-key',
          'A public key (whpk_) verifies; it cannot sign',
          { index },
        );
      }
      digest ??= webhookKeyTool.digestOf(
        this._endpointIdOf(input.endpointId),
        input.id,
        timestamp,
        input.body,
      );
      return `${ASYMMETRIC},${webhookKeyTool.signDigest(k.key, digest)}`;
    });
    return {
      'webhook-id': input.id,
      'webhook-timestamp': timestamp,
      'webhook-signature': signatures.join(' '),
    };
  }

  verify(input: WebhookVerifyInput): VerifiedWebhook {
    const keys = webhookKeyTool.keysOf(input.secrets);
    const hmacs = keys.flatMap((k) => (k.kind === 'hmac' ? [k.bytes] : []));
    const publics: KeyObject[] = keys.flatMap((k) =>
      k.kind === 'hmac' ? [] : [k.kind === 'public-key' ? k.key : createPublicKey(k.key)],
    );
    const endpointId = publics.length === 0 ? '' : this._endpointIdOf(input.endpointId);
    const id = this._headerOf(input.headers, 'webhook-id');
    const timestamp = this._headerOf(input.headers, 'webhook-timestamp');
    const signature = this._headerOf(input.headers, 'webhook-signature');
    const toleranceMs = input.toleranceMs ?? WEBHOOK_TOLERANCE_MS;
    if (!webhookHmac.isFresh(timestamp, toleranceMs, input.nowMs)) {
      throw new WebhookTimestampStaleError({ timestamp, toleranceMs });
    }
    if (
      !this._isSymmetric(hmacs, signature, id, timestamp, input.body) &&
      !this._isAsymmetric(publics, signature, [endpointId, id, timestamp], input.body)
    ) {
      throw new WebhookSignatureInvalidError({ id });
    }
    return { id, timestampS: Number(timestamp) };
  }

  /** Whether a `v1` entry matches under one of the secrets, compared in constant time. */
  private _isSymmetric(
    keys: readonly Buffer[],
    header: string,
    id: string,
    timestamp: string,
    body: string | Uint8Array,
  ): boolean {
    const given = this._entriesOf(header, SYMMETRIC);
    if (keys.length === 0 || given.length === 0) {
      return false;
    }
    const expected = keys.map((k) => webhookKeyTool.hmacOf(k, id, timestamp, body));
    return given.some((g) => expected.some((e) => webhookHmac.isEqual(e, g)));
  }

  /** Whether a `v2a` entry holds under one of the public keys. */
  private _isAsymmetric(
    keys: readonly KeyObject[],
    header: string,
    [endpointId, id, timestamp]: readonly [string, string, string],
    body: string | Uint8Array,
  ): boolean {
    const given = this._entriesOf(header, ASYMMETRIC);
    if (keys.length === 0 || given.length === 0) {
      return false;
    }
    const digest = webhookKeyTool.digestOf(endpointId, id, timestamp, body);
    return given.some((g) => keys.some((k) => webhookKeyTool.isSigned(k, digest, g)));
  }

  /** The endpoint id `v2a` signs: given, not empty, without a `.`. */
  private _endpointIdOf(endpointId: string | undefined): string {
    if (endpointId === undefined || endpointId === '' || endpointId.includes('.')) {
      throw new DeveloperError(
        'leyyo.webhook.invalid-endpoint-id',
        'An asymmetric (v2a) signature needs the id of the endpoint, without a dot',
        {
          endpointId,
          hint: 'v2a signs {endpointId}.{id}.{timestamp}.{body}; the sender gives the receiver the endpoint id with the public key, and a dot would make the content ambiguous.',
          fix: 'Give endpointId to sign and to verify, the same on both sides, e.g. ep_2fVZdC8Kx9TR4ZoCqHWt3NnLgRb.',
        },
      );
    }
    return endpointId;
  }

  /** A header by its name in any case; `WebhookHeaderAbsentError` when it is missing or empty. */
  private _headerOf(headers: WebhookHeaderSource, name: keyof WebhookHeaders): string {
    const entries = Object.entries(headers) as [string, string | readonly string[] | undefined][];
    const raw = entries.find(([k]) => k.toLowerCase() === name)?.[1];
    const value = (typeof raw === 'string' ? raw : raw?.[0])?.trim();
    if (value === undefined || value === '') {
      throw new WebhookHeaderAbsentError({ header: name });
    }
    return value;
  }

  /** The base64 parts of the entries of a version in a `webhook-signature` header. */
  private _entriesOf(header: string, version: string): readonly string[] {
    const prefix = `${version},`;
    return header
      .split(' ')
      .filter((p) => p.startsWith(prefix))
      .map((p) => p.slice(prefix.length));
  }
}

/** Signs and verifies webhooks by the Standard Webhooks spec. */
export const webhookSignature: WebhookSignature = new WebhookSignatureImpl();
