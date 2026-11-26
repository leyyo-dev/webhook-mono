import type { MemoryHttpClientHandler, MemoryHttpClientReply } from '@leyyo/http/testing';
import { webhookSignature, type VerifiedWebhook } from '@leyyo/webhook-signature';

/** A call the receiver got. */
export interface ReceivedWebhook {
  readonly url: string;
  /** Header names in lowercase. */
  readonly headers: Readonly<Record<string, string>>;
  /** The body as text. */
  readonly body: string;
}

/**
 * A receiver of webhooks without a network, for tests: it keeps every call and answers what
 * `answer` gives (200 by default). Hand `handle` to `MemoryHttpClientProvider` of
 * `@leyyo/http/testing`.
 */
export interface MemoryWebhookReceiver {
  /** The calls, in the order they came. */
  readonly calls: readonly ReceivedWebhook[];
  /** The answer of a call; set it to make the receiver fail, slow or gone. */
  answer: (call: ReceivedWebhook) => MemoryHttpClientReply | Promise<MemoryHttpClientReply>;
  /** The handler of `MemoryHttpClientProvider.create().handle(receiver.handle)`. */
  readonly handle: MemoryHttpClientHandler;
  /**
   * Checks the signature of a call with the secrets or public keys, as a real receiver would; a
   * public key (`v2a`) needs the endpoint's id.
   */
  verify(call: ReceivedWebhook, secrets: readonly string[], endpointId?: string): VerifiedWebhook;
  /** Forgets the calls and answers 200 again. */
  reset(): void;
}

const OK = (): MemoryHttpClientReply => ({ status: 200, headers: {}, body: new Uint8Array() });
const DECODER = new TextDecoder();

/** A new receiver with no calls. */
export function memoryWebhookReceiver(): MemoryWebhookReceiver {
  const calls: ReceivedWebhook[] = [];
  const receiver: MemoryWebhookReceiver = {
    calls,
    answer: OK,
    handle: (request) => {
      const headers: Record<string, string> = {};
      for (const [name, value] of Object.entries(request.headers)) {
        headers[name.toLowerCase()] = value;
      }
      const body = request.body instanceof Uint8Array ? DECODER.decode(request.body) : '';
      const call: ReceivedWebhook = { url: request.url, headers, body };
      calls.push(call);
      return receiver.answer(call);
    },
    verify: (call, secrets, endpointId) =>
      webhookSignature.verify({
        body: call.body,
        headers: call.headers,
        secrets,
        ...(endpointId === undefined ? {} : { endpointId }),
      }),
    reset: () => {
      calls.length = 0;
      receiver.answer = OK;
    },
  };
  return receiver;
}
