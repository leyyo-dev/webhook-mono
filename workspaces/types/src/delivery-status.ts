// leyyo-define:literal
const ITEMS = ['pending', 'failed', 'succeeded', 'dead'] as const;
/**
 * The state of a delivery: `pending` before its first try, `failed` waiting for the next one,
 * `succeeded` after a 2xx, `dead` with no try left (a replay makes a new delivery).
 */
export type DeliveryStatus = (typeof ITEMS)[number];
/** Every value of `DeliveryStatus`. */
export const DeliveryStatusItems: readonly [DeliveryStatus, ...DeliveryStatus[]] = ITEMS;
