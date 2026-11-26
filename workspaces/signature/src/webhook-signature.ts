import { randomBytes } from 'node:crypto';
import { DeveloperError } from '@leyyo/core';
import { WebhookHeaderAbsentError } from './errors/webhook-header-absent.error.ts';
import { WebhookSignatureInvalidError } from './errors/webhook-signature-invalid.error.ts';
import { WebhookTimestampStaleError } from './errors/webhook-timestamp-stale.error.ts';
import { webhookHmac } from './webhook-hmac.ts';

/** How far the timestamp of a received webhook may be from now, either way: 5 minutes. */
export const WEBHOOK_TOLERANCE_MS = 300_000;

const SECRET_PREFIX = 'whsec_';
const SECRET_BYTES = 32;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const VERSION = 'v1';

/** The headers of a signed webhook, by the Standard Webhooks spec. */
export interface WebhookHeaders {
  /** The id of the message; the same on every try, so a receiver drops repeats by it. */
  readonly 'webhook-id': string;
  /** Unix seconds of this try. */
  readonly 'webhook-timestamp': string;
  /** `v1,<base64>`, one per secret, separated by a space. */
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
  /** The secrets (`whsec_<base64>`); two during a rotation, each giving a signature. */
  readonly secrets: readonly string[];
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
  /** The secrets the sender may sign with; any of them may match. */
  readonly secrets: readonly string[];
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
 * Signs and verifies webhooks by the Standard Webhooks spec: an HMAC-SHA256 of
 * `{id}.{timestamp}.{body}`, with secrets of the form `whsec_<base64>`. Any receiver using a
 * library of the spec (Svix, Resend, ...) checks what `sign` gives, and `verify` checks what they
 * send.
 * @see https://www.standardwebhooks.com
 */
export interface WebhookSignature {
  /** A new secret: `whsec_` and 32 random bytes in base64. */
  createSecret(): string;
  /**
   * The three headers of a call. A developer error when there is no secret, a secret is not
   * base64, the id is empty or the timestamp is no whole number of seconds.
   */
  sign(input: WebhookSignInput): WebhookHeaders;
  /**
   * Checks a received call: its headers are there (`WebhookHeaderAbsentError`), its timestamp is
   * within the tolerance (`WebhookTimestampStaleError`) and one of its `v1` signatures matches
   * under one of the secrets (`WebhookSignatureInvalidError`), compared in constant time. Other
   * versions (`v1a`) are skipped. A developer error when a secret is not base64.
   */
  verify(input: WebhookVerifyInput): VerifiedWebhook;
}

class WebhookSignatureImpl implements WebhookSignature {
  createSecret(): string {
    return SECRET_PREFIX + randomBytes(SECRET_BYTES).toString('base64');
  }

  sign(input: WebhookSignInput): WebhookHeaders {
    const keys = this._keysOf(input.secrets);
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
    const content = this._contentOf(input.id, String(timestampS), input.body);
    const signatures = keys.map(
      (k) => `${VERSION},${webhookHmac.hmac('sha256', k, content, 'base64')}`,
    );
    return {
      'webhook-id': input.id,
      'webhook-timestamp': String(timestampS),
      'webhook-signature': signatures.join(' '),
    };
  }

  verify(input: WebhookVerifyInput): VerifiedWebhook {
    const keys = this._keysOf(input.secrets);
    const id = this._headerOf(input.headers, 'webhook-id');
    const timestamp = this._headerOf(input.headers, 'webhook-timestamp');
    const signature = this._headerOf(input.headers, 'webhook-signature');
    const toleranceMs = input.toleranceMs ?? WEBHOOK_TOLERANCE_MS;
    if (!webhookHmac.isFresh(timestamp, toleranceMs, input.nowMs)) {
      throw new WebhookTimestampStaleError({ timestamp, toleranceMs });
    }
    const content = this._contentOf(id, timestamp, input.body);
    const expected = keys.map((k) => webhookHmac.hmac('sha256', k, content, 'base64'));
    const given = this._signaturesOf(signature);
    if (!given.some((g) => expected.some((e) => webhookHmac.isEqual(e, g)))) {
      throw new WebhookSignatureInvalidError({ id });
    }
    return { id, timestampS: Number(timestamp) };
  }

  /** The key bytes of the secrets; a developer error for none or for one that is not base64. */
  private _keysOf(secrets: readonly string[]): readonly Buffer[] {
    if (secrets.length === 0) {
      throw new DeveloperError('leyyo.webhook.no-secret', 'A webhook needs at least one secret');
    }
    return secrets.map((s, index) => {
      const text = s.startsWith(SECRET_PREFIX) ? s.slice(SECRET_PREFIX.length) : s;
      if (!BASE64.test(text)) {
        // The secret itself never goes into the error, only its place in the list.
        throw new DeveloperError(
          'leyyo.webhook.invalid-secret',
          'A webhook secret is whsec_ and base64',
          { index },
        );
      }
      return Buffer.from(text, 'base64');
    });
  }

  /** `{id}.{timestamp}.{body}` as bytes. */
  private _contentOf(id: string, timestamp: string, body: string | Uint8Array): Buffer {
    return Buffer.concat([
      Buffer.from(`${id}.${timestamp}.`, 'utf8'),
      typeof body === 'string' ? Buffer.from(body, 'utf8') : body,
    ]);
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

  /** The base64 parts of the `v1` entries of a `webhook-signature` header. */
  private _signaturesOf(header: string): readonly string[] {
    const prefix = `${VERSION},`;
    return header
      .split(' ')
      .filter((p) => p.startsWith(prefix))
      .map((p) => p.slice(prefix.length));
  }
}

/** Signs and verifies webhooks by the Standard Webhooks spec. */
export const webhookSignature: WebhookSignature = new WebhookSignatureImpl();
