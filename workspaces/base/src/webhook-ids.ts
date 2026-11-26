import { createHash, randomUUID } from 'node:crypto';

/** The namespace of the name-based ids of messages (UUID v5); fixed, never changed. */
const NAMESPACE = Buffer.from('3f6c1a7e9b2d4c5e8a1f0b6d7c2e9a41', 'hex');

/** The ids of webhook records; not exported from the package. */
export interface WebhookIds {
  /** A new id with the prefix: `ep_`, `msg_`, `dlv_` and a UUID v4. */
  create(prefix: 'ep' | 'msg' | 'dlv'): string;
  /** The id of a message with a key: the same on every pod (`msg_` and a UUID v5 of the owner and the key). */
  keyed(owner: string, key: string): string;
}

class WebhookIdsImpl implements WebhookIds {
  create(prefix: 'ep' | 'msg' | 'dlv'): string {
    return `${prefix}_${randomUUID()}`;
  }

  keyed(owner: string, key: string): string {
    const hash = createHash('sha1')
      .update(NAMESPACE)
      .update(`${owner}\u0000${key}`, 'utf8')
      .digest();
    const bytes = hash.subarray(0, 16);
    bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50;
    bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
    const hex = bytes.toString('hex');
    return `msg_${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
  }
}

/** The ids of webhook records. */
export const webhookIds: WebhookIds = new WebhookIdsImpl();
