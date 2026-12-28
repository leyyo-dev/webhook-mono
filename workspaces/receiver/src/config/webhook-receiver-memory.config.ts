import { Config, Field } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/**
 * The exception that lets a memory store of webhook ids run outside `development` and `test`
 * (`WEBHOOK_RECEIVER_MEMORY_*`).
 */
@Config(FQN, { prefix: 'WEBHOOK_RECEIVER_MEMORY', onDemand: true })
export class WebhookReceiverMemoryConfig {
  /**
   * `WEBHOOK_RECEIVER_MEMORY_REASON`: why a memory store of webhook ids is fine in this
   * environment (one pod, a demo). Each pod keeps its own ids and loses them when it dies, so a
   * message may run once per pod; without a reason it is refused outside `development` and `test`.
   */
  @Field('string | undefined')
  reason?: string;
}
