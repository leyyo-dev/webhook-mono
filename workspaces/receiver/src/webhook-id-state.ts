// leyyo-define:literal
const ITEMS = ['claimed', 'running', 'done'] as const;
/**
 * What `WebhookIdStore.claim` found: `claimed` the id is new and now this call's, `running`
 * another call handles it, `done` it was handled already.
 */
export type WebhookIdState = (typeof ITEMS)[number];
/** Every value of `WebhookIdState`. */
export const WebhookIdStateItems: readonly [WebhookIdState, ...WebhookIdState[]] = ITEMS;
