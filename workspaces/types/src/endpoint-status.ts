// leyyo-define:literal
const ITEMS = ['active', 'paused', 'disabled'] as const;
/**
 * The state of an endpoint: `active` gets its deliveries; `paused` keeps them waiting until
 * `pausedUntil` (or until it is resumed); `disabled` gets none, and its waiting deliveries are dead.
 */
export type EndpointStatus = (typeof ITEMS)[number];
/** Every value of `EndpointStatus`. */
export const EndpointStatusItems: readonly [EndpointStatus, ...EndpointStatus[]] = ITEMS;
