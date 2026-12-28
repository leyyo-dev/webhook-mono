import { Config, Field } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/** Whether the schema of webhooks is made when the application starts (`WEBHOOK_SCHEMA_*`). */
@Config(FQN, { prefix: 'WEBHOOK_SCHEMA', onDemand: true })
export class WebhookSchemaConfig {
  /**
   * `WEBHOOK_SCHEMA_ON_START`: makes the tables or collections of the store at the start, for
   * webhooks alone; without it `SCHEMA_ON_START` of `@leyyo/core` decides for every package
   * (`schemaSteps.isOnStart`), and the deploy step `leyyo run core.schema` makes them (its step
   * `webhook`).
   */
  @Field('boolean | undefined')
  onStart?: boolean;
}
