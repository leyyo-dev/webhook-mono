import { randomUUID } from 'node:crypto';
import { defineInterceptor, DeveloperError, logger, type HandlerContext } from '@leyyo/core';
import { HTTP_REQUEST } from '@leyyo/server';
import {
  WebhookSchemeItems,
  WebhookSignatureInvalidError,
  webhookSchemes,
  type WebhookScheme,
} from '@leyyo/webhook-signature';
import { FQN } from './namespace.ts';
import { WebhookInProgressError } from './errors/webhook-in-progress.error.ts';
import type { WebhookIdStore } from './webhook-id-store.ts';
import { webhookReceivers, WEBHOOK_RECEIVER_DEFAULT_NAME } from './webhook-receivers.ts';

const log = logger.named('leyyo.webhook.receiver.VerifyWebhook');

/**
 * How long a handled message is kept by default: 24 hours, longer than the retries of the senders.
 * It is a dedupe window, not a replay guard: a scheme that signs no time (`github`, `shopify`)
 * passes the same call again after it.
 */
export const WEBHOOK_KEEP_MS = 86_400_000;

/** How long a call holds its id while it runs, at most, by default: 5 minutes. */
export const WEBHOOK_RUNNING_MS = 300_000;

/** The secrets of a route: a list, or a function that reads them (from config) on every call. */
export type WebhookSecrets =
  readonly string[] | (() => readonly string[] | Promise<readonly string[]>);

/** The options of `@VerifyWebhook`. */
export interface VerifyWebhookOptions {
  /** How the sender signs; `standard` (Standard Webhooks) by default. */
  readonly scheme?: WebhookScheme;
  /**
   * The secrets the sender may sign with; two during a rotation. A function reads them on every
   * call, so a secret from config takes effect without a restart:
   * `secrets: () => [config.get(BillingConfig).stripeWebhookSecret]`.
   */
  readonly secrets: WebhookSecrets;
  /** The id of the endpoint, for `standard` with a public key (`v2a`). */
  readonly endpointId?: string;
  /** How far a signed timestamp may be from now, either way; 5 minutes by default. */
  readonly toleranceMs?: number;
  /**
   * The public address the sender calls, for `qstash`: the `sub` claim of its signature must equal
   * it, so a message signed for another of your endpoints is refused. A function is read on every
   * call (from config). The route cannot know it itself behind a proxy or a gateway; not checked
   * when left out.
   */
  readonly url?: string | (() => string | Promise<string>);
  /**
   * The name of the store of `webhookReceivers` the keys of handled messages are kept in, so a
   * message runs once within `keepMs`; `main` by default (a memory store of the pod when none is
   * attached), `false` to run every call. The key is what the signature fixes (`key` of
   * `webhookSchemes.verify`), never an unsigned header, and not the path: one store dedupes a
   * message across the routes that share it.
   */
  readonly ids?: string | false;
  /**
   * How long a handled message is kept; `WEBHOOK_KEEP_MS` (24 hours) by default, shorter when the
   * signature stops passing sooner (the `exp` of `qstash`, the timestamp of `stripe` and `slack`).
   * A dedupe window, not a replay guard: handlers must be idempotent.
   */
  readonly keepMs?: number;
  /**
   * How long a call holds its id while its handler runs, at most; `WEBHOOK_RUNNING_MS` (5 minutes)
   * by default. A repeat after it runs the handler again, so give a handler that may take longer
   * a longer time (a pod that dies frees its ids only after it).
   */
  readonly runningMs?: number;
}

/** A message to run once: the store, its key, the id for errors and how long it is kept. */
interface OnceInput {
  readonly ids: WebhookIdStore;
  readonly key: string;
  readonly id: string;
  readonly keepMs: number;
}

/** The work of `@VerifyWebhook`: the signature first, then the message once. */
class WebhookGate {
  /** Verifies the call, then runs it once per signed key. */
  async run(
    ctx: HandlerContext,
    options: VerifyWebhookOptions,
    call: () => Promise<unknown>,
  ): Promise<unknown> {
    const request = ctx.find(HTTP_REQUEST);
    if (request?.rawBody === undefined) {
      // Not over HTTP, or a body without raw bytes (multipart): nothing to verify, never run.
      throw new WebhookSignatureInvalidError();
    }
    const scheme = options.scheme ?? 'standard';
    const secrets =
      typeof options.secrets === 'function' ? await options.secrets() : options.secrets;
    const url = typeof options.url === 'function' ? await options.url() : options.url;
    const verified = webhookSchemes.verify({
      scheme,
      body: request.rawBody,
      headers: request.headers,
      secrets,
      ...(options.endpointId === undefined ? {} : { endpointId: options.endpointId }),
      ...(options.toleranceMs === undefined ? {} : { toleranceMs: options.toleranceMs }),
      ...(url === undefined ? {} : { url }),
    });
    if (options.ids === false) {
      return call();
    }
    const ids = webhookReceivers.get(options.ids ?? WEBHOOK_RECEIVER_DEFAULT_NAME);
    // The key is signed: a replay with a changed id header is the same message (21-02). No path
    // in it: the same delivery on two routes of one store is one (21-01).
    const keepMs = options.keepMs ?? WEBHOOK_KEEP_MS;
    const untilMs = verified.keyUntilMs;
    return this._once(
      {
        ids,
        key: `${scheme}:${verified.key}`,
        id: verified.id ?? verified.key,
        keepMs:
          untilMs === undefined ? keepMs : Math.min(keepMs, Math.max(untilMs - Date.now(), 1)),
      },
      options,
      call,
    );
  }

  /** Runs a message once: a handled one answers without the handler, a running one 409. */
  private async _once(
    { ids, key, id, keepMs }: OnceInput,
    options: VerifyWebhookOptions,
    call: () => Promise<unknown>,
  ): Promise<unknown> {
    const token = randomUUID();
    const state = await ids.claim(key, options.runningMs ?? WEBHOOK_RUNNING_MS, token);
    if (state === 'done') {
      // Handled already: the sender did not see the answer; it gets one, the handler runs once.
      return undefined;
    }
    if (state === 'running') {
      throw new WebhookInProgressError({ id });
    }
    let result: unknown;
    try {
      result = await call();
    } catch (e) {
      try {
        await ids.release(key, token);
      } catch (failed) {
        // The caller gets the error of the handler; the id is free once `runningMs` is over.
        log.warn('the id of a failed webhook could not be freed', failed, { id, store: ids.name });
      }
      throw e;
    }
    try {
      await ids.complete(key, keepMs);
    } catch (e) {
      // The message is handled: an error now would make the sender send it again.
      log.warn('a handled webhook could not be marked done', e, { id, store: ids.name });
    }
    return result;
  }
}

const webhookGate = new WebhookGate();

const def = defineInterceptor<VerifyWebhookOptions>({
  fqn: FQN.of('VerifyWebhook'),
  contexts: ['http'],
  // The signature is the call's credential: the route needs no other security, and no security
  // layer either (`secures-itself`: no `leyyo.core.security.none` for it, common-1378).
  // Only on a route: the whole application never takes one sender's signature (common-1752).
  tags: ['security', 'secures-itself', 'route-only'],
  // Around the checks and the input pipeline: nothing reads a call before its signature holds.
  wraps: 'call',
  validate: (options) => {
    const given = options as Partial<VerifyWebhookOptions> | undefined;
    const secrets: unknown = given?.secrets;
    if (typeof secrets !== 'function' && !Array.isArray(secrets)) {
      throw new DeveloperError(
        'leyyo.webhook.receiver.no-secrets',
        '@VerifyWebhook(...) needs options.secrets',
        {
          hint: 'The signature of a webhook is checked with the secrets the sender signs with.',
          fix: '@VerifyWebhook({ secrets: () => [config.get(HooksConfig).secret] })',
        },
      );
    }
    const ids: unknown = given?.ids;
    if (ids !== undefined && ids !== false && typeof ids !== 'string') {
      throw new DeveloperError(
        'leyyo.webhook.receiver.invalid-ids',
        '@VerifyWebhook(...) names its store of ids, or gives false',
        {
          hint: 'The stores of webhook ids are attached by name to webhookReceivers.',
          fix: "@VerifyWebhook({ secrets, ids: 'payments' }) after WebhookReceiverRecords.create('payments').configure({ store: 'main' }).attach()",
        },
      );
    }
    if (ids !== false) {
      // Checked by the start (`WebhookReceiverHost`), so an unknown name stops it.
      webhookReceivers.need(typeof ids === 'string' ? ids : WEBHOOK_RECEIVER_DEFAULT_NAME);
    }
    const scheme: unknown = given?.scheme;
    if (scheme !== undefined && !(WebhookSchemeItems as readonly unknown[]).includes(scheme)) {
      throw new DeveloperError(
        'leyyo.webhook.receiver.unknown-scheme',
        `@VerifyWebhook(...) has no scheme ${JSON.stringify(scheme)}`,
        { scheme, fix: `One of ${WebhookSchemeItems.join(', ')}, or none for 'standard'.` },
      );
    }
  },
  callback: (
    ctx: HandlerContext,
    options: VerifyWebhookOptions,
    call: () => Promise<unknown>,
  ): Promise<unknown> => webhookGate.run(ctx, options, call),
});

/**
 * Takes a route only for webhooks signed by their sender: `@VerifyWebhook({ scheme, secrets })`.
 * It checks the signature over the raw body of the call (`HttpRequest.rawBody`) before the other
 * checks and the input pipeline, so a forged or changed call never reaches the handler (401:
 * `WebhookHeaderAbsentError`, `WebhookTimestampStaleError`, `WebhookSignatureInvalidError` of
 * `@leyyo/webhook-signature`). It runs a message once within `keepMs` (24 hours), by a key the
 * signature fixes: a repeat of a handled message is answered without running the handler, one
 * still running answers 409 (`WebhookInProgressError`), and a failed handler frees the key for the
 * next try. A dedupe, not a replay guard: GitHub and Shopify sign no time, so the same call passes
 * again after `keepMs`; handlers must be idempotent. It is the route's security (tags `security`
 * and `secures-itself`): the signature authenticates the sender, and the route has no user. On an
 * application that authenticates every route, put `@Public()` of `@leyyo/security` next to it,
 * which drops that `@Authenticate` and never this check; put on a controller, it stays under a
 * method's `@Public()` too (`@leyyo/core` 2.0.277 or later). The route returns nothing: a repeat
 * answers without a body.
 */
export const VerifyWebhook = def.factory((options: VerifyWebhookOptions) => def.decorate(options));
