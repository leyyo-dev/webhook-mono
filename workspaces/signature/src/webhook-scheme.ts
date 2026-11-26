// leyyo-define:literal
const ITEMS = ['standard', 'stripe', 'github', 'slack', 'shopify'] as const;
/**
 * How a sender signs its webhooks: `standard` by the Standard Webhooks spec (Svix, Resend, Clerk,
 * `@leyyo/webhook`), or the own scheme of Stripe, GitHub, Slack or Shopify.
 */
export type WebhookScheme = (typeof ITEMS)[number];
/** Every value of `WebhookScheme`. */
export const WebhookSchemeItems: readonly [WebhookScheme, ...WebhookScheme[]] = ITEMS;
