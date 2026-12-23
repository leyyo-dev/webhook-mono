import { config, deployment, DeveloperError, developerWarnings } from '@leyyo/core';
import { WebhookMemoryConfig } from './config/webhook-memory.config.ts';
import type { WebhookStore } from './store.ts';
import { memoryWebhookStore } from './testing/memory.ts';

/** The name of the store webhooks run on, and the one `webhooks.get()` answers without a name. */
export const WEBHOOK_DEFAULT_NAME = 'main';

/** How a store of webhooks is attached: the exception of a memory store. */
export interface WebhookAttachOptions {
  /**
   * Lets a memory store run outside `development` and `test`, with the reason; it loses what it
   * holds when the pod dies. `WEBHOOK_MEMORY_REASON` does the same for every memory store.
   */
  readonly memory?: { readonly reason: string };
}

/** An attached store and how it came. */
interface Attached {
  readonly store: WebhookStore;
  readonly options: WebhookAttachOptions;
  readonly isMemory: boolean;
  /** Whether a memory store passed the check against the environment: checked, and logged, once. */
  isChecked: boolean;
  opened?: Promise<void> | undefined;
}

/** The stores of the process by name, shared by the endpoints and the messages; not exported. */
export interface WebhookStoreHolder {
  /** Whether the store `main` is attached. */
  readonly isConfigured: boolean;
  /** The names of the attached stores. */
  readonly names: readonly string[];
  /** The store `main`, before it is opened; `undefined` without one. */
  readonly current: WebhookStore | undefined;
  /** Whether the store `main` keeps its records in memory. */
  readonly isMemory: boolean;
  /**
   * Adds a store by name.
   * @throws {DeveloperError} `leyyo.webhook.name-taken`, `leyyo.webhook.invalid-name`,
   * `leyyo.webhook.memory-refused` (a memory store made after the start outside `development` and
   * `test` without a reason).
   */
  attach(
    name: string,
    store: WebhookStore,
    options: WebhookAttachOptions,
    isMemory: boolean,
  ): WebhookStore;
  /**
   * The store of a name (`main` by default); a memory `main` is made when none is attached.
   * @throws {DeveloperError} `leyyo.webhook.unknown`, `leyyo.webhook.memory-refused`.
   */
  get(name?: string): WebhookStore;
  /** The store of a name, or `undefined`; makes none. */
  find(name?: string): WebhookStore | undefined;
  /**
   * The store `main`, opened once (a memory one made when none is attached). A memory `main` no
   * start checked yet is checked here first, so a process that never starts its webhooks is
   * checked at its first call.
   * @throws {DeveloperError} `leyyo.webhook.memory-refused`.
   */
  open(): Promise<WebhookStore>;
  /**
   * Checks the memory store `main` against the environment; `webhooks.start()` calls it, so a
   * memory store attached before the start is refused there. Either way a store is checked, and
   * logged, once; before the config stage the variable cannot be read and the check waits.
   * @throws {DeveloperError} `leyyo.webhook.memory-refused`.
   */
  checkMemory(): void;
  /** Called when the store `main` is attached, so a started host starts its sender. */
  onMain(callback: (() => void) | undefined): void;
  /** Only for tests: forgets the stores. */
  $testReset(): void;
}

const NAME = /^[a-z][a-z0-9-]{0,62}$/;

class WebhookStoreHolderImpl implements WebhookStoreHolder {
  private readonly _stores = new Map<string, Attached>();
  private _onMain: (() => void) | undefined;
  /** Set once the start checked the stores: a memory store made since is checked when made. */
  private _isChecked = false;

  get isConfigured(): boolean {
    return this._stores.has(WEBHOOK_DEFAULT_NAME);
  }

  get names(): readonly string[] {
    return [...this._stores.keys()];
  }

  get current(): WebhookStore | undefined {
    return this._stores.get(WEBHOOK_DEFAULT_NAME)?.store;
  }

  get isMemory(): boolean {
    return this._stores.get(WEBHOOK_DEFAULT_NAME)?.isMemory ?? false;
  }

  attach(
    name: string,
    store: WebhookStore,
    options: WebhookAttachOptions,
    isMemory: boolean,
  ): WebhookStore {
    if (!NAME.test(name)) {
      throw new DeveloperError(
        'leyyo.webhook.invalid-name',
        `The store name ${name} of webhooks is not kebab-case`,
        { name, fix: "Name it in lowercase kebab-case; webhooks run on 'main'." },
      );
    }
    if (this._stores.has(name)) {
      throw new DeveloperError(
        'leyyo.webhook.name-taken',
        `The store ${name} of webhooks is attached already`,
        {
          name,
          store: store.name,
          current: this._stores.get(name)?.store.name,
          fix: 'Attach each store once, with a name of its own.',
        },
      );
    }
    const attached: Attached = { store, options, isMemory, isChecked: false };
    if (isMemory && this._isChecked) {
      // Made after the start (a memory `main` made by its first call): checked here, so a refused
      // one fails the call that made it and is never kept.
      this._checkMemory(name, attached);
    }
    this._stores.set(name, attached);
    if (name === WEBHOOK_DEFAULT_NAME) {
      this._onMain?.();
    }
    return store;
  }

  get(name = WEBHOOK_DEFAULT_NAME): WebhookStore {
    const found = this._stores.get(name);
    if (found !== undefined) {
      return found.store;
    }
    if (name !== WEBHOOK_DEFAULT_NAME) {
      throw new DeveloperError('leyyo.webhook.unknown', `No store ${name} of webhooks`, {
        name,
        known: this.names,
        fix: `Attach it at start, e.g. WebhookRecords.create('${name}').configure({ store: 'main' }).attach() of @leyyo/webhook-records.`,
      });
    }
    // The memory `main` made by its first call: checked before it is kept, so a refused one fails
    // the call that made it and keeps nothing.
    const made: Attached = {
      store: memoryWebhookStore(),
      options: {},
      isMemory: true,
      isChecked: false,
    };
    this._checkMemory(name, made);
    this._stores.set(name, made);
    this._onMain?.();
    return made.store;
  }

  find(name = WEBHOOK_DEFAULT_NAME): WebhookStore | undefined {
    return this._stores.get(name)?.store;
  }

  async open(): Promise<WebhookStore> {
    const store = this.get();
    const attached = this._stores.get(WEBHOOK_DEFAULT_NAME);
    if (attached === undefined) {
      return store;
    }
    if (attached.isMemory && !attached.isChecked) {
      // A process that never starts its webhooks has no start to fail at: the first call that
      // needs the store checks it.
      this._checkMemory(WEBHOOK_DEFAULT_NAME, attached);
    }
    attached.opened ??= store.open().catch((e: unknown) => {
      attached.opened = undefined;
      throw e;
    });
    await attached.opened;
    return store;
  }

  checkMemory(): void {
    this._isChecked = true;
    const attached = this._stores.get(WEBHOOK_DEFAULT_NAME);
    if (attached?.isMemory === true) {
      this._checkMemory(WEBHOOK_DEFAULT_NAME, attached);
    }
  }

  onMain(callback: (() => void) | undefined): void {
    this._onMain = callback;
  }

  $testReset(): void {
    this._stores.clear();
    this._isChecked = false;
  }

  /**
   * `docs/stores.md` of leyyo/common-mono: a warning in `development` and `test`, a reason
   * elsewhere. Each store is checked, and logged, once, whichever comes first: the start or the
   * first call that needs it.
   */
  private _checkMemory(name: string, attached: Attached): void {
    if (attached.isChecked) {
      return;
    }
    const environment = deployment.environment;
    if (environment === 'development' || environment === 'test') {
      developerWarnings.warn(
        'leyyo.webhook.memory',
        `The store ${name} of webhooks keeps its records in memory`,
        {
          name,
          hint: 'A memory store keeps the endpoints, messages and deliveries of one pod and loses them when the pod dies; outside development and test it needs a reason.',
          fix: `Attach a store: WebhookRecords.create('${name}').configure({ store: 'main' }).attach() of @leyyo/webhook-records.`,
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
    const reason = [attached.options.memory?.reason, config.get(WebhookMemoryConfig).reason].find(
      (i) => typeof i === 'string' && i.trim() !== '',
    );
    if (reason === undefined) {
      throw new DeveloperError(
        'leyyo.webhook.memory-refused',
        `The store ${name} of webhooks would keep its records in memory in ${environment}`,
        {
          name,
          environment,
          hint: 'A memory store loses the endpoints, messages and deliveries it holds when the pod dies, and every pod keeps its own, so it runs outside development and test only with a stated reason.',
          fix: `For an application that runs one pod, state why memory is fine; one line is enough:\nWEBHOOK_MEMORY_REASON='one pod'\n(or webhooks.attachMemory('${name}', { memory: { reason: 'one pod' } })). With several pods, attach a shared store: WebhookRecords.create('${name}').configure({ store: 'main' }).attach() of @leyyo/webhook-records.`,
        },
      );
    }
    developerWarnings.warn(
      'leyyo.webhook.memory.exception',
      `The store ${name} of webhooks keeps its records in memory in ${environment}`,
      {
        name,
        environment,
        reason,
        hint: 'The reason is taken as given and cannot be checked. A memory store loses the endpoints, messages and deliveries it holds when the pod dies, and every pod keeps its own.',
      },
    );
    attached.isChecked = true;
  }
}

/** The stores of webhooks. */
export const webhookStoreHolder: WebhookStoreHolder = new WebhookStoreHolderImpl();
