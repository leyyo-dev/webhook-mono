import {
  drainNeeds,
  Injectable,
  OnBootstrap,
  OnDrain,
  OnServe,
  OnShutdown,
  scheduledRounds,
  settings,
} from '@leyyo/core';
import { webhooks } from './webhooks.ts';
import { WebhookSettings } from './webhook.settings.ts';

/** How long the drain waits for the round that runs: within the default force exit (10 s). */
const DRAIN_MS = 5_000;

/** The name of the round of webhooks in `scheduledRounds` of `@leyyo/core`. */
const ROUND = 'leyyo.webhook';

/**
 * Puts webhooks into the lifecycle: the sender starts when the application gets ready and stops
 * when it drains. Without a store it starts nothing until one is attached (a memory `main` made by
 * the first call starts it then). It also puts the sender into the "scheduled" entry point of
 * `@leyyo/core`: the round `leyyo.webhook` of `scheduledRounds`, added at bootstrap and removed at
 * shutdown, runs `webhooks.tick({ deadline })` at every tick of a platform cron when the sender
 * keeps no timer of its own (`WebhookSettings.isTimed: false`), from the start until the drain.
 */
@Injectable()
export class WebhookHost {
  /** Removes the round added at bootstrap; a no-op once the rounds of core were reset. */
  private static _removeRound: (() => void) | undefined;
  /** Whether the sender started and has not begun to drain: a tick sends only then. */
  private static _isRunning = false;

  /** Adds the round of webhooks to `scheduledRounds`, once. */
  @OnBootstrap()
  schedule(): void {
    // Asked of the rounds, not kept here: a test may reset the rounds of core in between.
    if (!scheduledRounds.names.includes(ROUND)) {
      WebhookHost._removeRound = scheduledRounds.add(ROUND, async (t) => {
        if (
          !WebhookHost._isRunning ||
          !webhooks.isConfigured ||
          settings.get(WebhookSettings).isTimed
        ) {
          // Before the start, without a store yet, during the drain, or when the sender's own
          // timer runs the rounds.
          return;
        }
        // The claims use the time the round runs, not the planned time of the tick: a delivery
        // due between the two is sent now instead of at the next tick.
        await webhooks.tick(t.deadline === undefined ? {} : { deadline: t.deadline });
      });
    }
  }

  /**
   * Opens the store, checks the HTTP client and starts the sender, once the checks of the start
   * passed (common-1774): a start that fails them never sends.
   */
  @OnServe()
  async start(): Promise<void> {
    if (webhooks.isConfigured) {
      drainNeeds.need('webhook', DRAIN_MS);
    }
    await webhooks.start();
    // A store attached later (a memory `main` made by the first call) is ticked from then on.
    WebhookHost._isRunning = true;
  }

  /** Stops the sender and waits for the round that runs. */
  @OnDrain({ timeoutMs: DRAIN_MS })
  async stop(): Promise<void> {
    WebhookHost._isRunning = false;
    await webhooks.stop();
  }

  /** Removes the round of webhooks from `scheduledRounds`. */
  @OnShutdown()
  unschedule(): void {
    WebhookHost._removeRound?.();
    WebhookHost._removeRound = undefined;
  }
}
