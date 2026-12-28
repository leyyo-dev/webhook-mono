import {
  backgroundWork,
  BaseError,
  config,
  DeveloperError,
  HookSet,
  logger,
  provider,
  settings,
  systemInfo,
  type StopWork,
} from '@leyyo/core';
import {
  HttpClientAddressRefusedError,
  HttpClientProvider,
  type HttpClientReply,
} from '@leyyo/http';
import { webhookSignature } from '@leyyo/webhook-signature';
import { WebhookConfig } from './config/webhook.config.ts';
import type { DeliveryOutcome } from './delivery-outcome.ts';
import type { DisableReason } from '@leyyo/webhook-types';
import { endpointSecrets } from './endpoint-secrets.ts';
import { endpointUrlTool } from './endpoint-url.tool.ts';
import type { WebhookDeliveryEvent, WebhookEndpointEvent, WebhookHook } from './hook.ts';
import { webhookMetrics } from './metrics.ts';
import type {
  DeliveryUpdate,
  EndpointCondition,
  EndpointPatch,
  WebhookAttemptRecord,
  WebhookDeliveryRecord,
  WebhookEndpointRecord,
  WebhookMessageRecord,
  WebhookStore,
} from './store.ts';
import { webhookStoreHolder } from './webhook-store-holder.ts';
import { WebhookSettings } from './webhook.settings.ts';
import { FQN } from './leyyo/namespace.ts';

/** What one round did, by outcome. */
export type SendRound = Readonly<Record<DeliveryOutcome, number>>;

/** The sender of deliveries; `webhooks` hands it its rounds. Not exported from the package. */
export interface WebhookSender {
  /** The hooks of webhooks. */
  readonly hooks: HookSet<WebhookHook>;
  /** Whether the timer runs. */
  readonly isStarted: boolean;
  /**
   * One round: claims the due deliveries and sends them, at `at` or, without it, at the store's
   * clock (`WebhookStore.now`, the process clock for a store without one).
   */
  runDue(at?: Date): Promise<SendRound>;
  /** Rounds until one finds less than a batch or the deadline passes. */
  tick(options: { readonly at?: Date; readonly deadline?: Date }): Promise<SendRound>;
  /**
   * Checks the HTTP client provider and the settings, and starts the timer.
   * @throws {DeveloperError} `leyyo.webhook.no-http-client`, `leyyo.webhook.unguarded-http-client`,
   * `leyyo.webhook.invalid-settings`.
   */
  start(): void;
  /** Stops the timer and waits for the round that runs. */
  stop(): Promise<void>;
  /** The secret keys of `v2a` signatures (`WEBHOOK_SIGNING_KEYS`); none before the config is loaded. */
  signingKeys(): readonly string[];
  /** Only for tests. */
  $testReset(): void;
}

/** What a round shares between its deliveries. */
interface RoundState {
  readonly store: WebhookStore;
  readonly at: Date;
  /** When the claims of the round began (`performance.now()`). */
  readonly claimedAt: number;
  readonly options: WebhookSettings;
  readonly endpoints: Map<string, Promise<WebhookEndpointRecord | undefined>>;
  readonly messages: Map<string, Promise<WebhookMessageRecord | undefined>>;
  readonly busy: Map<string, number>;
  /** The last write of each endpoint's health, so the writes of one endpoint run one by one. */
  readonly health: Map<string, Promise<void>>;
}

/** What a try sends. */
interface TryInput {
  readonly delivery: WebhookDeliveryRecord;
  readonly endpoint: WebhookEndpointRecord;
  readonly message: WebhookMessageRecord;
  readonly url: string;
  readonly secrets: readonly string[];
}

/** A `Retry-After` of an answer: seconds to wait, or the time (epoch ms) of an HTTP date. */
type RetryAfter = { readonly waitMs: number } | { readonly untilMs: number };

/** How a try ended, before it is written. */
interface TryEnd {
  readonly kind: 'succeeded' | 'failed' | 'dead' | 'gone';
  readonly status?: number;
  readonly error?: string;
  /** What `Retry-After` asked: a wait in milliseconds, or an absolute time (an HTTP date). */
  readonly retryAfter?: RetryAfter;
}

const log = logger.named(FQN.of('WebhookSender'));

/** The most bytes of an answer the sender reads; a longer one fails the try. */
const MAX_REPLY_BYTES = 1_048_576;
/** The bytes of an answer kept with its attempt. */
const HEAD_BYTES = 1024;
/** How often old attempts and messages are removed. */
const PRUNE_EVERY_MS = 600_000;
/** The most messages a round removes; when there were as many, the next round goes on. */
const PRUNE_MESSAGES = 500;
/**
 * How long the deliveries of a message the store does not give yet wait for it, by their
 * `createdAt`: a store without transactions writes the message first but shows it only once its
 * deliveries are written, and the emit may run on another pod with another clock. Fixed and
 * generous, not `leaseMs`; after it, the message counts as removed.
 */
const MESSAGE_WRITE_MS = 300_000;
/** How long such a delivery is put back before it looks for its message again. */
const MESSAGE_RETRY_MS = 5_000;
const DECODER = new TextDecoder('utf-8', { fatal: false });

const emptyRound = (): Record<DeliveryOutcome, number> => ({
  succeeded: 0,
  failed: 0,
  dead: 0,
  postponed: 0,
});

class WebhookSenderImpl implements WebhookSender {
  readonly hooks = new HookSet<WebhookHook>('webhook', '@leyyo/webhook');
  private _isStarted = false;
  /** Cancels the planned round (`backgroundWork.retryLater`). */
  private _cancelNext: StopWork | undefined;
  private _round: Promise<unknown> | undefined;
  private _lastPruneMs = 0;
  /** The name of this pod in the claims. */
  private readonly _owner =
    systemInfo.pid === undefined
      ? systemInfo.instance
      : `${systemInfo.instance}:${String(systemInfo.pid)}`;

  get isStarted(): boolean {
    return this._isStarted;
  }

  async runDue(time?: Date): Promise<SendRound> {
    const store = await webhookStoreHolder.open();
    const at = time ?? (store.now === undefined ? new Date() : await store.now());
    const options = settings.get(WebhookSettings);
    await this._prune(store, at, options);
    const claimedAt = performance.now();
    const claimed = await store.claimDue({
      now: at,
      limit: Math.max(1, options.batchSize),
      owner: this._owner,
      until: new Date(at.getTime() + Math.max(1, options.leaseMs)),
    });
    const state: RoundState = {
      store,
      at,
      claimedAt,
      options,
      endpoints: new Map(),
      messages: new Map(),
      busy: new Map(),
      health: new Map(),
    };
    const round = emptyRound();
    const queue = [...claimed];
    const errors: unknown[] = [];
    const worker = async (): Promise<void> => {
      for (let delivery = queue.shift(); delivery !== undefined; delivery = queue.shift()) {
        try {
          const outcome = await this._deliver(state, delivery);
          round[outcome]++;
          webhookMetrics.finished(outcome);
        } catch (e) {
          // The store failed: no new call starts, the ones on their way end before the round does.
          errors.push(e);
          await this._giveBack(state, queue.splice(0));
        }
      }
    };
    const workers = Math.min(Math.max(1, options.concurrency), queue.length);
    await Promise.all(Array.from({ length: workers }, () => worker()));
    if (errors.length > 0) {
      throw errors[0];
    }
    return round;
  }

  async tick(options: { readonly at?: Date; readonly deadline?: Date }): Promise<SendRound> {
    const total = emptyRound();
    const batchSize = Math.max(1, settings.get(WebhookSettings).batchSize);
    for (;;) {
      const round = await this.runDue(options.at);
      let count = 0;
      for (const outcome of Object.keys(round) as DeliveryOutcome[]) {
        total[outcome] += round[outcome];
        count += round[outcome];
      }
      if (
        count < batchSize ||
        (options.deadline !== undefined && Date.now() >= options.deadline.getTime())
      ) {
        return total;
      }
    }
  }

  signingKeys(): readonly string[] {
    return config.isLoaded ? (config.get(WebhookConfig).signingKeys ?? []) : [];
  }

  start(): void {
    if (this._isStarted) {
      return;
    }
    this._checkProvider();
    // A key that cannot be read stops the start, not every call later.
    for (const key of this.signingKeys()) {
      webhookSignature.publicKeyOf(key);
    }
    const options = settings.get(WebhookSettings);
    if (options.leaseMs <= options.timeoutMs) {
      throw new DeveloperError(
        'leyyo.webhook.invalid-settings',
        'leaseMs of WebhookSettings must be longer than timeoutMs',
        {
          leaseMs: options.leaseMs,
          timeoutMs: options.timeoutMs,
          hint: 'A claim must outlive the call it covers, or another pod sends the same delivery while the first call still runs.',
          fix: 'Give leaseMs well above timeoutMs, e.g. { "leaseMs": 60000, "timeoutMs": 15000 }.',
        },
      );
    }
    this._isStarted = true;
    if (options.isTimed) {
      this._next(0);
    }
  }

  async stop(): Promise<void> {
    this._isStarted = false;
    this._cancelNext?.();
    this._cancelNext = undefined;
    await this._round;
  }

  $testReset(): void {
    this._cancelNext?.();
    this._cancelNext = undefined;
    this._isStarted = false;
    this._round = undefined;
    this._lastPruneMs = 0;
    this.hooks.$testReset();
  }

  /** The HTTP client provider, which must guard addresses. */
  private _checkProvider(): HttpClientProvider {
    const sender = provider.find(HttpClientProvider);
    if (sender === undefined) {
      throw new DeveloperError('leyyo.webhook.no-http-client', 'Webhooks need an HTTP client', {
        hint: 'Deliveries are sent through the provider of the http-client area of @leyyo/http.',
        fix: "import { UndiciProvider } from '@leyyo/http-undici';\nUndiciProvider.create().client({ timeoutMs: 15_000 }).attach();",
      });
    }
    if (!sender.supportsAddressGuard) {
      throw new DeveloperError(
        'leyyo.webhook.unguarded-http-client',
        `The ${sender.tech} provider cannot guard the addresses of webhooks`,
        {
          tech: sender.tech,
          hint: 'The URLs of endpoints come from users; without the address guard a delivery could reach the metadata service of the cloud or the services of the cluster (SSRF).',
          fix: 'Attach a provider that guards addresses: undici, axios, got or superagent.',
        },
      );
    }
    return sender;
  }

  /**
   * Waits `ms` and runs a round; the next wait is 0 after a full batch, else the interval. The wait
   * is a planned try of `backgroundWork` (unref'd on Node.js, due at the next tick on an isolate),
   * and the round is deferred work, so the stop of the application waits for its last writes.
   */
  private _next(ms: number): void {
    if (!this._isStarted) {
      return;
    }
    this._cancelNext = backgroundWork.retryLater(
      'leyyo.webhook.WebhookSender.round',
      ms,
      () => {
        const options = settings.get(WebhookSettings);
        const round = this.runDue()
          .then((done) => {
            const count = Object.values(done).reduce((sum, i) => sum + i, 0);
            this._next(count >= Math.max(1, options.batchSize) ? 0 : options.intervalMs);
          })
          .catch((e: unknown) => {
            log.warn('a round of webhooks failed; the next one tries again', e);
            this._next(options.intervalMs);
          });
        this._round = round;
        return round;
      },
      { isPending: true },
    );
  }

  /** Removes old attempts, deliveries and messages every 10 minutes, or until none is left. */
  private async _prune(store: WebhookStore, at: Date, options: WebhookSettings): Promise<void> {
    if (at.getTime() - this._lastPruneMs < PRUNE_EVERY_MS) {
      return;
    }
    this._lastPruneMs = at.getTime();
    await store.pruneAttempts(new Date(at.getTime() - Math.max(0, options.attemptTtlMs)));
    const before = new Date(at.getTime() - Math.max(0, options.messageTtlMs));
    if ((await store.pruneMessages(before, PRUNE_MESSAGES)) >= PRUNE_MESSAGES) {
      this._lastPruneMs = 0;
    }
  }

  /** Puts claimed deliveries back untried; one that cannot be waits for the end of its claim. */
  private async _giveBack(
    { store, at }: RoundState,
    deliveries: readonly WebhookDeliveryRecord[],
  ): Promise<void> {
    for (const delivery of deliveries) {
      try {
        await store.postpone(delivery.id, this._owner, at);
      } catch (e) {
        log.warn('claimed webhook deliveries wait for the end of their claim', e);
        return;
      }
    }
  }

  /** One claimed delivery: its checks, its call, and what is written after. */
  private async _deliver(
    state: RoundState,
    delivery: WebhookDeliveryRecord,
  ): Promise<DeliveryOutcome> {
    const { store, at, options } = state;
    let endpoint = await this._endpointOf(state, delivery.endpointId);
    if (endpoint?.status === 'paused' && !this._isResting(endpoint, at)) {
      // Unless its owner changed it meanwhile; then it is taken as it is now.
      endpoint = await this._updateEndpoint(
        state,
        endpoint.id,
        { status: 'active', pausedUntil: null, updatedAt: at.toISOString() },
        { status: 'paused', pausedUntil: endpoint.pausedUntil ?? null },
      );
    }
    if (endpoint?.status !== 'active') {
      return this._setAside(state, delivery, endpoint);
    }
    const endpointId = endpoint.id;
    // The place is taken before the next await, so a parallel worker sees it.
    if ((state.busy.get(endpointId) ?? 0) >= Math.max(1, options.perEndpoint)) {
      await store.postpone(delivery.id, this._owner, at);
      return 'postponed';
    }
    state.busy.set(endpointId, (state.busy.get(endpointId) ?? 0) + 1);
    try {
      const message = await this._messageOf(state, delivery.messageId);
      if (message === undefined) {
        // Not yet, while the emit may still be writing it; removed only after that.
        if (at.getTime() - Date.parse(delivery.createdAt) < MESSAGE_WRITE_MS) {
          await store.postpone(delivery.id, this._owner, new Date(at.getTime() + MESSAGE_RETRY_MS));
          return 'postponed';
        }
        return await this._die(state, delivery, 'message-removed');
      }
      let url: string;
      let secrets: readonly string[];
      try {
        url = endpointUrlTool.check(endpoint.url);
        secrets = [...endpointSecrets.signingOf(endpoint, at), ...this.signingKeys()];
      } catch (e) {
        log.error('a webhook delivery cannot be sent', { deliveryId: delivery.id, error: e });
        return await this._die(state, delivery, this._nameOf(e));
      }
      // A try of this round may have paused or disabled the endpoint meanwhile (its write is in the
      // round's cache); a call already on its way finishes, the next ones wait or die.
      const latest = await this._endpointOf(state, endpointId);
      if (latest?.status !== 'active') {
        return await this._setAside(state, delivery, latest);
      }
      // The rest of the round when its receivers are slow: past its claim another pod would send
      // the same delivery, so it goes back and the next round claims it anew.
      if (!this._isCovered(state)) {
        await store.postpone(delivery.id, this._owner, at);
        return 'postponed';
      }
      return await this._try(state, { delivery, endpoint, message, url, secrets });
    } finally {
      state.busy.set(endpointId, (state.busy.get(endpointId) ?? 1) - 1);
    }
  }

  /** Whether the pause of an endpoint still runs at `at`; one without an end does. */
  private _isResting(endpoint: WebhookEndpointRecord, at: Date): boolean {
    return endpoint.pausedUntil === undefined || Date.parse(endpoint.pausedUntil) > at.getTime();
  }

  /** What becomes of a delivery whose endpoint is not active: it dies, or waits for a paused one. */
  private _setAside(
    state: RoundState,
    delivery: WebhookDeliveryRecord,
    endpoint: WebhookEndpointRecord | undefined,
  ): Promise<DeliveryOutcome> {
    if (endpoint?.status !== 'paused') {
      const error = endpoint === undefined ? 'endpoint-removed' : 'endpoint-disabled';
      return this._die(state, delivery, error);
    }
    const { pausedUntil } = endpoint;
    return this._hold(
      state,
      delivery,
      pausedUntil === undefined ? undefined : Date.parse(pausedUntil),
    );
  }

  /**
   * Puts a delivery of a paused endpoint back, held: `resume` makes it due at once. It is looked
   * at again after `pauseMs` at the latest, so one held just as the endpoint was resumed never
   * waits for the end of a long pause.
   */
  private async _hold(
    state: RoundState,
    delivery: WebhookDeliveryRecord,
    until: number | undefined,
  ): Promise<DeliveryOutcome> {
    const latest = state.at.getTime() + Math.max(1, state.options.pauseMs);
    const nextAt = new Date(Math.min(until ?? latest, latest));
    await state.store.postpone(delivery.id, this._owner, nextAt, { isHeld: true });
    return 'postponed';
  }

  /** Whether the claims of the round still hold for a whole call (`timeoutMs`). */
  private _isCovered(state: RoundState): boolean {
    // `start` refuses a lease no longer than a call; a round run without it sends all the same.
    const spareMs = state.options.leaseMs - state.options.timeoutMs;
    return spareMs <= 0 || performance.now() - state.claimedAt <= spareMs;
  }

  /**
   * Calls the receiver once, signed with the endpoint's secrets and keys, and writes the try.
   * @see Standard Webhooks v1
   */
  private async _try(state: RoundState, input: TryInput): Promise<DeliveryOutcome> {
    const { at, options } = state;
    const { delivery, endpoint, message, url, secrets } = input;
    const body = new TextEncoder().encode(message.body);
    const signed = webhookSignature.sign({
      id: message.id,
      timestampS: Math.floor(Date.now() / 1000),
      body,
      secrets,
      endpointId: endpoint.id,
    });
    const startedAt = performance.now();
    let reply: HttpClientReply | undefined;
    let failure: unknown;
    try {
      reply = await provider.get(HttpClientProvider).send({
        method: 'POST',
        url,
        headers: {
          ...signed,
          'content-type': 'application/json',
          'user-agent': options.userAgent,
        },
        body,
        timeoutMs: Math.max(1, options.timeoutMs),
        maxResponseBytes: MAX_REPLY_BYTES,
        addressGuard: { allowHosts: options.allowHosts },
      });
    } catch (e) {
      failure = e;
    }
    const durationMs = Math.round(performance.now() - startedAt);
    webhookMetrics.called(durationMs / 1000);
    const end = this._endOf(reply, failure);
    const attempt = delivery.attempt + 1;
    const record: WebhookAttemptRecord = {
      deliveryId: delivery.id,
      endpointId: endpoint.id,
      attempt,
      at: at.toISOString(),
      durationMs,
      ...(end.status === undefined ? {} : { status: end.status }),
      ...(end.error === undefined ? {} : { error: end.error }),
      ...(reply === undefined || reply.body.byteLength === 0
        ? {}
        : { responseHead: DECODER.decode(reply.body.subarray(0, HEAD_BYTES)) }),
    };
    const waits = options.schedule;
    const isLast = end.kind === 'failed' && attempt > waits.length;
    const kind = isLast ? 'dead' : end.kind;
    const update: DeliveryUpdate = {
      status: kind === 'gone' ? 'dead' : kind,
      attempt,
      ...(end.status === undefined ? {} : { lastStatus: end.status }),
      ...(end.error === undefined ? {} : { lastError: end.error }),
      ...(kind === 'failed'
        ? { nextAt: this._nextAt(at, waits[attempt - 1] ?? 0, options, end.retryAfter) }
        : { doneAt: at.toISOString() }),
    };
    if (!(await state.store.finishTry(delivery.id, this._owner, update, record))) {
      log.warn('the claim of a webhook delivery was lost before its try was written', {
        deliveryId: delivery.id,
      });
    }
    await this._serialHealth(state, endpoint.id, () => this._afterTry(state, endpoint.id, kind));
    if (update.status === 'dead') {
      this._deadEvent(delivery, update, at);
      return 'dead';
    }
    return kind === 'succeeded' ? 'succeeded' : 'failed';
  }

  /** How the call ended. */
  private _endOf(reply: HttpClientReply | undefined, failure: unknown): TryEnd {
    if (reply === undefined) {
      const error = this._nameOf(failure);
      return failure instanceof HttpClientAddressRefusedError
        ? { kind: 'dead', error }
        : { kind: 'failed', error };
    }
    const status = reply.status;
    if (status >= 200 && status < 300) {
      return { kind: 'succeeded', status };
    }
    if (status === 410) {
      return { kind: 'gone', status };
    }
    const retryAfter =
      status === 429 || status === 503
        ? this._retryAfterOf(reply.headers['retry-after'])
        : undefined;
    return { kind: 'failed', status, ...(retryAfter === undefined ? {} : { retryAfter }) };
  }

  /**
   * The time of the next try: the wait of the schedule with its jitter; or what `Retry-After`
   * asked, as it is (no jitter: the receiver chose it), sooner than the schedule too, at most twice
   * the wait. Seconds count from the round's time; an HTTP date is a time of its own.
   */
  private _nextAt(
    at: Date,
    waitMs: number,
    options: WebhookSettings,
    retryAfter: RetryAfter | undefined,
  ): string {
    const start = at.getTime();
    const latest = start + Math.max(0, waitMs) * 2;
    if (retryAfter !== undefined) {
      const asked = 'waitMs' in retryAfter ? start + retryAfter.waitMs : retryAfter.untilMs;
      return new Date(Math.min(latest, Math.max(start, asked))).toISOString();
    }
    const jitter = Math.min(1, Math.max(0, options.jitter));
    const ms = Math.max(0, waitMs) * (1 - jitter + Math.random() * 2 * jitter);
    return new Date(start + Math.round(ms)).toISOString();
  }

  /** What a `Retry-After` asks: seconds or an HTTP date; `undefined` for neither. */
  private _retryAfterOf(value: string | undefined): RetryAfter | undefined {
    if (value === undefined) {
      return undefined;
    }
    if (/^\d+$/.test(value.trim())) {
      return { waitMs: Number(value.trim()) * 1000 };
    }
    const date = Date.parse(value);
    return Number.isNaN(date) ? undefined : { untilMs: date };
  }

  /**
   * Runs a write of an endpoint's health after the one before it in this round, so two tries of
   * one endpoint never read the same streak. Two pods may still race; the streak is a guide, and
   * the next dead delivery corrects it.
   */
  private async _serialHealth(
    state: RoundState,
    endpointId: string,
    write: () => Promise<void>,
  ): Promise<void> {
    const before = state.health.get(endpointId) ?? Promise.resolve();
    const next = before.then(write);
    state.health.set(
      endpointId,
      next.catch(() => undefined),
    );
    await next;
  }

  /** Writes what a try means for its endpoint: its streak, its failures, a pause or a disable. */
  private async _afterTry(
    state: RoundState,
    endpointId: string,
    kind: TryEnd['kind'],
  ): Promise<void> {
    const { store, at, options } = state;
    const now = at.toISOString();
    const current = await store.findEndpoint(endpointId);
    if (current === undefined) {
      return;
    }
    if (kind === 'succeeded') {
      if (current.failureStreak !== 0 || current.failingSince !== undefined) {
        await this._updateEndpoint(state, endpointId, {
          failureStreak: 0,
          failingSince: null,
          updatedAt: now,
        });
      }
      return;
    }
    if (kind === 'gone') {
      await this._disable(state, current, 'gone');
      return;
    }
    const failingSince = current.failingSince ?? now;
    const streak = kind === 'dead' ? current.failureStreak + 1 : current.failureStreak;
    if (at.getTime() - Date.parse(failingSince) >= Math.max(0, options.disableAfterMs)) {
      await this._disable(state, { ...current, failureStreak: streak }, 'failing');
      return;
    }
    const isPaused =
      kind === 'dead' && current.status === 'active' && streak >= Math.max(1, options.pauseAfter);
    const pausedUntil = new Date(at.getTime() + Math.max(1, options.pauseMs)).toISOString();
    if (streak === current.failureStreak && failingSince === current.failingSince && !isPaused) {
      return;
    }
    const written = await this._updateEndpoint(
      state,
      endpointId,
      {
        failureStreak: streak,
        failingSince,
        ...(isPaused ? { status: 'paused', pausedUntil } : {}),
        updatedAt: now,
      },
      isPaused ? { status: 'active' } : undefined,
    );
    // Not when its owner paused or disabled it meanwhile.
    if (isPaused && written?.status === 'paused' && written.pausedUntil === pausedUntil) {
      this._endpointEvent('endpointPaused', current, { failureStreak: streak, pausedUntil }, at);
    }
  }

  /** Disables an endpoint for a reason of the sender. */
  private async _disable(
    state: RoundState,
    endpoint: WebhookEndpointRecord,
    reason: DisableReason,
  ): Promise<void> {
    if (endpoint.status === 'disabled') {
      return;
    }
    const written = await this._updateEndpoint(
      state,
      endpoint.id,
      {
        status: 'disabled',
        disabledReason: reason,
        pausedUntil: null,
        failureStreak: endpoint.failureStreak,
        updatedAt: state.at.toISOString(),
      },
      { status: endpoint.status },
    );
    if (written?.disabledReason !== reason) {
      // Its owner changed it meanwhile, or it is gone; the next failure looks again.
      return;
    }
    log.warn('a webhook endpoint was disabled', { endpointId: endpoint.id, reason });
    this._endpointEvent(
      'endpointDisabled',
      endpoint,
      { failureStreak: endpoint.failureStreak, reason },
      state.at,
    );
  }

  /** A delivery that dies without a try (its endpoint or message is gone, or it cannot be sent). */
  private async _die(
    state: RoundState,
    delivery: WebhookDeliveryRecord,
    error: string,
  ): Promise<DeliveryOutcome> {
    const update: DeliveryUpdate = {
      status: 'dead',
      attempt: delivery.attempt,
      lastError: error,
      doneAt: state.at.toISOString(),
    };
    const record: WebhookAttemptRecord = {
      deliveryId: delivery.id,
      endpointId: delivery.endpointId,
      attempt: delivery.attempt,
      at: state.at.toISOString(),
      durationMs: 0,
      error,
    };
    await state.store.finishTry(delivery.id, this._owner, update, record);
    this._deadEvent(delivery, update, state.at);
    return 'dead';
  }

  /** The endpoint, read once a round. */
  private _endpointOf(state: RoundState, id: string): Promise<WebhookEndpointRecord | undefined> {
    let found = state.endpoints.get(id);
    if (found === undefined) {
      found = state.store.findEndpoint(id);
      state.endpoints.set(id, found);
    }
    return found;
  }

  /** The message, read once a round. */
  private _messageOf(state: RoundState, id: string): Promise<WebhookMessageRecord | undefined> {
    let found = state.messages.get(id);
    if (found === undefined) {
      found = state.store.findMessage(id);
      state.messages.set(id, found);
    }
    return found;
  }

  /** Writes a patch of an endpoint and keeps what was written for the rest of the round. */
  private async _updateEndpoint(
    state: RoundState,
    id: string,
    patch: EndpointPatch,
    only?: EndpointCondition,
  ): Promise<WebhookEndpointRecord | undefined> {
    const updated = state.store.updateEndpoint(id, patch, only);
    state.endpoints.set(id, updated);
    return updated;
  }

  /** Tells the hooks of an endpoint the sender paused or disabled. */
  private _endpointEvent(
    event: 'endpointPaused' | 'endpointDisabled',
    endpoint: WebhookEndpointRecord,
    extra: Pick<WebhookEndpointEvent, 'failureStreak' | 'pausedUntil' | 'reason'>,
    at: Date,
  ): void {
    if (this.hooks.isEmpty) {
      return;
    }
    this.hooks.$leyyo.emit(event, (): WebhookEndpointEvent => ({
      endpointId: endpoint.id,
      owner: endpoint.owner,
      ...extra,
      at: at.toISOString(),
    }));
  }

  /** Tells the hooks of a delivery that died. */
  private _deadEvent(delivery: WebhookDeliveryRecord, update: DeliveryUpdate, at: Date): void {
    if (this.hooks.isEmpty) {
      return;
    }
    this.hooks.$leyyo.emit('deliveryDead', (): WebhookDeliveryEvent => ({
      deliveryId: delivery.id,
      messageId: delivery.messageId,
      endpointId: delivery.endpointId,
      owner: delivery.owner,
      attempt: update.attempt,
      ...(update.lastStatus === undefined ? {} : { lastStatus: update.lastStatus }),
      ...(update.lastError === undefined ? {} : { lastError: update.lastError }),
      at: at.toISOString(),
    }));
  }

  /** The class name of an error, as a try keeps it. */
  private _nameOf(e: unknown): string {
    return e instanceof BaseError || e instanceof Error ? e.name : typeof e;
  }
}

/** The sender of webhook deliveries. */
export const webhookSender: WebhookSender = new WebhookSenderImpl();
