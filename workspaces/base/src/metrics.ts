import { metricFactory, testResets, type MetricCounter, type MetricHistogram } from '@leyyo/core';
import type { DeliveryOutcome } from './delivery-outcome.ts';

/**
 * The Prometheus metrics of webhooks, created through `metricFactory` of `@leyyo/core` at their
 * first use; never the URL or the owner as a label.
 */
export interface WebhookMetrics {
  /** Counts a claimed delivery by how it ended. */
  finished(outcome: DeliveryOutcome): void;
  /** Measures a call to a receiver, in seconds. */
  called(seconds: number): void;
  /** Only for tests: forgets the metrics; they are created again at their first use. */
  $testReset(): void;
}

interface WebhookMetricSet {
  readonly deliveries: MetricCounter;
  readonly duration: MetricHistogram;
}

class WebhookMetricsImpl implements WebhookMetrics {
  private _metrics: WebhookMetricSet | undefined;

  finished(outcome: DeliveryOutcome): void {
    this._create().deliveries.inc({ result: outcome });
  }

  called(seconds: number): void {
    this._create().duration.observe({}, Math.max(0, seconds));
  }

  $testReset(): void {
    this._metrics = undefined;
  }

  /** Creates the metrics in `metricFactory` once. */
  private _create(): WebhookMetricSet {
    this._metrics ??= {
      deliveries: metricFactory.createCounter({
        name: 'webhook_deliveries_total',
        help: 'Claimed webhook deliveries, by how they ended',
        labelNames: ['result'],
      }),
      duration: metricFactory.createHistogram({
        name: 'webhook_delivery_duration_seconds',
        help: 'How long a call to a webhook receiver took',
        labelNames: [],
      }),
    };
    return this._metrics;
  }
}

/** The metrics of webhooks. */
export const webhookMetrics: WebhookMetrics = new WebhookMetricsImpl();

// Back to the start in a test: testResets.$testRun() of @leyyo/core.
testResets.register('leyyo.webhook.metrics', () => {
  webhookMetrics.$testReset();
});
