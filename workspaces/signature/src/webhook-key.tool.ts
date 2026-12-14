import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign,
  verify,
  type KeyObject,
} from 'node:crypto';
import { DeveloperError } from '@leyyo/core';
import { webhookHmac } from './webhook-hmac.ts';

const HMAC_PREFIX = 'whsec_';
const SECRET_KEY_PREFIX = 'whsk_';
const PUBLIC_KEY_PREFIX = 'whpk_';
const SECRET_BYTES = 32;
const ED25519_BYTES = 32;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
/**
 * The DER of a PKCS #8 ed25519 private key before its 32-byte seed (RFC 8410).
 * @see RFC 8410 7
 */
const PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
/**
 * The DER of an SPKI ed25519 public key before its 32 bytes (RFC 8410).
 * @see RFC 8410 4
 */
const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

/** A key of a list given to `sign` or `verify`, by its kind. */
type WebhookKey =
  | { readonly kind: 'hmac'; readonly bytes: Buffer }
  | { readonly kind: 'secret-key'; readonly key: KeyObject }
  | { readonly kind: 'public-key'; readonly key: KeyObject };

/** An ed25519 key pair of the spec: `whsk_` and `whpk_`, each base64 of 32 bytes. */
export interface WebhookKeyPair {
  /** `whsk_` and the base64 of the 32-byte seed: it signs; keep it secret. */
  readonly secretKey: string;
  /** `whpk_` and the base64 of the 32-byte public key: give it to the receivers. */
  readonly publicKey: string;
}

/** The secrets and keys of webhooks, and what each version signs; not exported from the package. */
export interface WebhookKeyTool {
  /** A new symmetric secret: `whsec_` and 32 random bytes in base64. */
  createSecret(): string;
  /** A new ed25519 key pair. */
  createKeyPair(): WebhookKeyPair;
  /**
   * The public key (`whpk_`) of a secret key (`whsk_`).
   * @throws {DeveloperError} `leyyo.webhook.invalid-secret` for anything else.
   */
  publicKeyOf(secretKey: string): string;
  /**
   * The keys of a list: `whsec_` (or bare base64) an HMAC secret, `whsk_` a secret key, `whpk_` a
   * public key. A developer error for an empty list or a key that cannot be read; the error names
   * its place in the list, never the key.
   */
  keysOf(secrets: readonly string[]): readonly WebhookKey[];
  /** The base64 HMAC-SHA256 of `v1` over `{id}.{timestamp}.{body}`. */
  hmacOf(key: Buffer, id: string, timestamp: string, body: string | Uint8Array): string;
  /** The SHA-256 that `v2a` signs: of `{endpointId}.{id}.{timestamp}.{body}`. */
  digestOf(endpointId: string, id: string, timestamp: string, body: string | Uint8Array): Buffer;
  /** The base64 ed25519 signature of a digest. */
  signDigest(key: KeyObject, digest: Buffer): string;
  /** Whether a base64 signature of a digest holds under a public key. */
  isSigned(key: KeyObject, digest: Buffer, signature: string): boolean;
}

class WebhookKeyToolImpl implements WebhookKeyTool {
  createSecret(): string {
    return HMAC_PREFIX + randomBytes(SECRET_BYTES).toString('base64');
  }

  createKeyPair(): WebhookKeyPair {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    return {
      secretKey: SECRET_KEY_PREFIX + this._seedOf(privateKey).toString('base64'),
      publicKey: PUBLIC_KEY_PREFIX + this._rawOf(publicKey).toString('base64'),
    };
  }

  publicKeyOf(secretKey: string): string {
    const [key] = this.keysOf([secretKey]);
    if (key?.kind !== 'secret-key') {
      throw this._invalid(0);
    }
    return PUBLIC_KEY_PREFIX + this._rawOf(createPublicKey(key.key)).toString('base64');
  }

  keysOf(secrets: readonly string[]): readonly WebhookKey[] {
    if (secrets.length === 0) {
      throw new DeveloperError('leyyo.webhook.no-secret', 'A webhook needs at least one secret');
    }
    return secrets.map((s, index) => this._keyOf(s, index));
  }

  hmacOf(key: Buffer, id: string, timestamp: string, body: string | Uint8Array): string {
    return webhookHmac.hmac('sha256', key, this._contentOf([id, timestamp], body), 'base64');
  }

  digestOf(endpointId: string, id: string, timestamp: string, body: string | Uint8Array): Buffer {
    return createHash('sha256')
      .update(this._contentOf([endpointId, id, timestamp], body))
      .digest();
  }

  signDigest(key: KeyObject, digest: Buffer): string {
    return sign(null, digest, key).toString('base64');
  }

  isSigned(key: KeyObject, digest: Buffer, signature: string): boolean {
    if (!BASE64.test(signature)) {
      return false;
    }
    return verify(null, digest, key, Buffer.from(signature, 'base64'));
  }

  /** One key of a list, by its prefix. */
  private _keyOf(secret: string, index: number): WebhookKey {
    if (secret.startsWith(SECRET_KEY_PREFIX)) {
      const seed = this._bytesOf(secret.slice(SECRET_KEY_PREFIX.length), ED25519_BYTES);
      if (seed === undefined) {
        throw this._invalid(index);
      }
      const der = Buffer.concat([PKCS8_PREFIX, seed]);
      return {
        kind: 'secret-key',
        key: createPrivateKey({ key: der, format: 'der', type: 'pkcs8' }),
      };
    }
    if (secret.startsWith(PUBLIC_KEY_PREFIX)) {
      const raw = this._bytesOf(secret.slice(PUBLIC_KEY_PREFIX.length), ED25519_BYTES);
      if (raw === undefined) {
        throw this._invalid(index);
      }
      const der = Buffer.concat([SPKI_PREFIX, raw]);
      return {
        kind: 'public-key',
        key: createPublicKey({ key: der, format: 'der', type: 'spki' }),
      };
    }
    const text = secret.startsWith(HMAC_PREFIX) ? secret.slice(HMAC_PREFIX.length) : secret;
    const bytes = this._bytesOf(text);
    if (bytes === undefined) {
      throw this._invalid(index);
    }
    return { kind: 'hmac', bytes };
  }

  /** The error of a key that cannot be read: its place in the list, never the key. */
  private _invalid(index: number): DeveloperError {
    return new DeveloperError(
      'leyyo.webhook.invalid-secret',
      'A webhook secret is whsec_, whsk_ or whpk_ and base64',
      { index },
    );
  }

  /** The parts joined with `.`, then `.` and the body, as bytes. */
  private _contentOf(parts: readonly string[], body: string | Uint8Array): Buffer {
    return Buffer.concat([
      Buffer.from(`${parts.join('.')}.`, 'utf8'),
      typeof body === 'string' ? Buffer.from(body, 'utf8') : body,
    ]);
  }

  /** The bytes of base64 text, of the given length when one is given; `undefined` otherwise. */
  private _bytesOf(text: string, length?: number): Buffer | undefined {
    if (!BASE64.test(text)) {
      return undefined;
    }
    const bytes = Buffer.from(text, 'base64');
    return length !== undefined && bytes.length !== length ? undefined : bytes;
  }

  /** The 32-byte seed of an ed25519 private key. */
  private _seedOf(key: KeyObject): Buffer {
    return key.export({ format: 'der', type: 'pkcs8' }).subarray(PKCS8_PREFIX.length);
  }

  /** The 32 bytes of an ed25519 public key. */
  private _rawOf(key: KeyObject): Buffer {
    return key.export({ format: 'der', type: 'spki' }).subarray(SPKI_PREFIX.length);
  }
}

/** The secrets and keys of webhooks. */
export const webhookKeyTool: WebhookKeyTool = new WebhookKeyToolImpl();
