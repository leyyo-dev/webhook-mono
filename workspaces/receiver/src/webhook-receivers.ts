import {
  config,
  deployment,
  DeveloperError,
  developerWarnings,
  logger,
  testResets,
} from '@leyyo/core';
import { WebhookReceiverMemoryConfig } from './config/webhook-receiver-memory.config.ts';
import { memoryWebhookIdStore, type WebhookIdStore } from './webhook-id-store.ts';
import { FQN } from './leyyo/namespace.ts';

/** The name of the store `webhookReceivers.get()` answers, and `@VerifyWebhook` uses, by default. */
export const WEBHOOK_RECEIVER_DEFAULT_NAME = 'main';

/** How a store of webhook ids is attached: the exception of a memory store. */
export interface WebhookReceiverAttachOptions {
  /**
   * Lets a memory store run outside `development` and `test`, with the reason: every pod keeps its
   * own ids, so a message may run once per pod. `WEBHOOK_RECEIVER_MEMORY_REASON` does the same for
   * every memory store.
   */
  readonly memory?: { readonly reason: string };
}

/** The stores of webhook ids of the process, by name. */
export interface WebhookReceivers {
  /**
   * The store of a name (`main` by default). Without an attached `main`, a memory one is made for
   * it (`attachMemory`).
   * @throws {DeveloperError} `leyyo.webhook.receiver.unknown` for another name never attached;
   * `leyyo.webhook.receiver.memory-refused` outside `development` and `test` without a reason:
   * for a memory `main` made here (it is not kept), and for a memory store no start checked yet
   * (a process that never starts `WebhookReceiverHost`: its first call checks, once).
   */
  get(name?: string): WebhookIdStore;
  /** The store of a name, or `undefined`; makes none. */
  find(name?: string): WebhookIdStore | undefined;
  /** The names of the attached stores. */
  readonly names: readonly string[];
  /**
   * Adds a store by name; the setups of the store packages call it
   * (`WebhookReceiverRecords.create(name).configure({ store }).attach()`), and an application
   * may attach a store of its own. Only the application attaches.
   * @throws {DeveloperError} `leyyo.webhook.receiver.name-taken` for a name attached before;
   * `leyyo.webhook.receiver.invalid-name` for a name that is not kebab-case.
   */
  attach(
    name: string,
    store: WebhookIdStore,
    options?: WebhookReceiverAttachOptions,
  ): WebhookIdStore;
  /**
   * Adds a memory store of one pod: a developer warning in `development` and `test`, elsewhere
   * refused at the start unless a reason is given (`memory: { reason }`,
   * `WEBHOOK_RECEIVER_MEMORY_REASON`).
   * @throws {DeveloperError} The errors of `attach`, `leyyo.webhook.receiver.memory-refused`.
   */
  attachMemory(name?: string, options?: WebhookReceiverAttachOptions): WebhookIdStore;
  /**
   * Notes a store name a route uses (`@VerifyWebhook({ ids })`), so the start checks it: an
   * unknown name and a memory `main` that may not run stop the start, not the first call.
   */
  need(name: string): void;
  /**
   * Checks the names the routes use and opens every store not opened yet; `WebhookReceiverHost`
   * calls it in the start. A route on `main` without an attached `main` gets a memory one.
   * @throws {DeveloperError} `leyyo.webhook.receiver.unknown`,
   * `leyyo.webhook.receiver.memory-refused`, and the errors of the stores' `open`.
   */
  open(): Promise<void>;
  /** Stops the work of the stores; `WebhookReceiverHost` calls it at drain. */
  stop(): Promise<void>;
  /** Only for tests: forgets the stores and the names the routes use. */
  $testReset(): void;
}

/** An attached store and how it came. */
interface Attached {
  readonly store: WebhookIdStore;
  readonly options: WebhookReceiverAttachOptions;
  readonly isMemory: boolean;
  /** Whether a memory store passed the check against the environment: checked, and logged, once. */
  isChecked: boolean;
  isOpened: boolean;
}

const NAME = /^[a-z][a-z0-9-]{0,62}$/;

const log = logger.named(FQN.of('WebhookReceivers'));

class WebhookReceiversImpl implements WebhookReceivers {
  private readonly _stores = new Map<string, Attached>();
  /** The names the routes use; kept across resets, as the decorators that noted them are. */
  private readonly _needed = new Set<string>();
  /** Set by the first `open`: a memory store made since is checked when it is made. */
  private _isOpened = false;

  get names(): readonly string[] {
    return [...this._stores.keys()];
  }

  get(name = WEBHOOK_RECEIVER_DEFAULT_NAME): WebhookIdStore {
    const found = this._stores.get(name);
    if (found !== undefined) {
      if (found.isMemory && !found.isChecked) {
        // A process that never starts `WebhookReceiverHost` has no start to fail at: the first
        // call that asks for the store checks it.
        this._checkMemory(name, found);
      }
      return found.store;
    }
    if (name !== WEBHOOK_RECEIVER_DEFAULT_NAME) {
      throw new DeveloperError(
        'leyyo.webhook.receiver.unknown',
        `No store ${name} of webhook ids`,
        {
          name,
          known: this.names,
          fix: `Attach it at start, e.g. WebhookReceiverRecords.create('${name}').configure({ store: 'main' }).attach() of @leyyo/webhook-receiver-records.`,
        },
      );
    }
    // The memory `main` made by its first call: checked before it is kept, so a refused one fails
    // the call that made it and keeps nothing. A memory store needs no opening.
    const made: Attached = {
      store: memoryWebhookIdStore(),
      options: {},
      isMemory: true,
      isChecked: false,
      isOpened: false,
    };
    this._checkMemory(name, made);
    this._stores.set(name, made);
    return made.store;
  }

  find(name = WEBHOOK_RECEIVER_DEFAULT_NAME): WebhookIdStore | undefined {
    return this._stores.get(name)?.store;
  }

  attach(
    name: string,
    store: WebhookIdStore,
    options: WebhookReceiverAttachOptions = {},
  ): WebhookIdStore {
    return this._add(name, store, options, false);
  }

  attachMemory(
    name = WEBHOOK_RECEIVER_DEFAULT_NAME,
    options: WebhookReceiverAttachOptions = {},
  ): WebhookIdStore {
    return this._add(name, memoryWebhookIdStore(), options, true);
  }

  need(name: string): void {
    this._needed.add(name);
  }

  async open(): Promise<void> {
    this._isOpened = true;
    for (const name of this._needed) {
      this.get(name);
    }
    for (const [name, attached] of this._stores) {
      if (attached.isOpened) {
        continue;
      }
      if (attached.isMemory) {
        this._checkMemory(name, attached);
      }
      await attached.store.open?.();
      attached.isOpened = true;
      log.info('webhook id store opened', { name, store: attached.store.name });
    }
  }

  async stop(): Promise<void> {
    await Promise.all(
      [...this._stores.values()].map(async (a) => {
        await a.store.stop?.();
      }),
    );
  }

  $testReset(): void {
    this._stores.clear();
    this._isOpened = false;
  }

  private _add(
    name: string,
    store: WebhookIdStore,
    options: WebhookReceiverAttachOptions,
    isMemory: boolean,
  ): WebhookIdStore {
    if (!NAME.test(name)) {
      throw new DeveloperError(
        'leyyo.webhook.receiver.invalid-name',
        `The store name ${name} of webhook ids is not kebab-case`,
        { name, fix: "Name it in lowercase kebab-case, e.g. 'main' or 'payments'." },
      );
    }
    if (this._stores.has(name)) {
      throw new DeveloperError(
        'leyyo.webhook.receiver.name-taken',
        `The store ${name} of webhook ids is attached already`,
        {
          name,
          store: store.name,
          fix: 'Attach each store once, with a name of its own.',
        },
      );
    }
    const attached: Attached = { store, options, isMemory, isChecked: false, isOpened: false };
    if (isMemory && this._isOpened) {
      // Made after the start (a memory `main` made by its first call): checked here, so a refused
      // one fails the call that made it and is never kept. A memory store needs no opening.
      this._checkMemory(name, attached);
      attached.isOpened = true;
    }
    this._stores.set(name, attached);
    return store;
  }

  /**
   * `docs/stores.md` of leyyo/common-mono: a warning in `development` and `test`, a reason
   * elsewhere. Each store is checked, and logged, once, whichever comes first: the start or the
   * first call that asks for it.
   */
  private _checkMemory(name: string, attached: Attached): void {
    if (attached.isChecked) {
      return;
    }
    const environment = deployment.environment;
    if (environment === 'development' || environment === 'test') {
      developerWarnings.warn(
        'leyyo.webhook.receiver.memory',
        `The store ${name} of webhook ids keeps them in memory`,
        {
          name,
          hint: 'A memory store keeps the ids of one pod: with several pods a message may run once per pod, and a restart forgets them; outside development and test it needs a reason.',
          fix: `Attach a store: WebhookReceiverRecords.create('${name}').configure({ store: 'main' }).attach() of @leyyo/webhook-receiver-records.`,
        },
      );
      attached.isChecked = true;
      return;
    }
    if (!config.isLoaded) {
      // A call before the config stage: the variable cannot be read yet, so the check waits for
      // the start or for the first call after it.
      return;
    }
    // The option first, the variable second; an empty text of one never hides the other.
    const reason = [
      attached.options.memory?.reason,
      config.get(WebhookReceiverMemoryConfig).reason,
    ].find((i) => typeof i === 'string' && i.trim() !== '');
    if (reason === undefined) {
      throw new DeveloperError(
        'leyyo.webhook.receiver.memory-refused',
        `The store ${name} of webhook ids would keep them in memory in ${environment}`,
        {
          name,
          environment,
          hint: 'A memory store keeps the ids of one pod: with several pods a message may run once per pod, so it runs outside development and test only with a stated reason.',
          fix: `For an application that runs one pod, state why memory is fine; one line is enough:\nWEBHOOK_RECEIVER_MEMORY_REASON='one pod'\n(or webhookReceivers.attachMemory('${name}', { memory: { reason: 'one pod' } })). With several pods, attach a shared store: WebhookReceiverRecords.create('${name}').configure({ store: 'main' }).attach() of @leyyo/webhook-receiver-records.`,
        },
      );
    }
    developerWarnings.warn(
      'leyyo.webhook.receiver.memory.exception',
      `The store ${name} of webhook ids keeps them in memory in ${environment}`,
      {
        name,
        environment,
        reason,
        hint: 'The reason is taken as given and cannot be checked. A memory store keeps the ids of one pod: with several pods a message may run once per pod, and a restart forgets them.',
      },
    );
    attached.isChecked = true;
  }
}

/** The stores of webhook ids of the process: `webhookReceivers.get('main').claim(...)`. */
export const webhookReceivers: WebhookReceivers = new WebhookReceiversImpl();

// Back to the start in a test: testResets.$testRun() of @leyyo/core.
testResets.register('leyyo.webhook.receiver.webhookReceivers', () => {
  webhookReceivers.$testReset();
});
