// leyyo-define:literal
const ITEMS = ['owner', 'gone', 'failing'] as const;
/**
 * Why an endpoint is disabled: its owner disabled it, it answered `410 Gone`, or it failed for
 * `disableAfterMs` without a success.
 */
export type DisableReason = (typeof ITEMS)[number];
/** Every value of `DisableReason`. */
export const DisableReasonItems: readonly [DisableReason, ...DisableReason[]] = ITEMS;
