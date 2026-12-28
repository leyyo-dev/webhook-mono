import { Config, Field } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/** The exception that lets a memory store of webhooks run outside `development` and `test` (`WEBHOOK_MEMORY_*`). */
@Config(FQN, { prefix: 'WEBHOOK_MEMORY', onDemand: true })
export class WebhookMemoryConfig {
  /**
   * `WEBHOOK_MEMORY_REASON`: why a memory store of webhooks is fine in this environment (a demo, a
   * preview deploy). It keeps the endpoints and messages of one pod and loses them when the pod
   * dies; without a reason it is refused outside `development` and `test`.
   */
  @Field('string | undefined')
  reason?: string;
}
