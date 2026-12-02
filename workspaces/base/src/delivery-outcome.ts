// leyyo-define:literal
const ITEMS = ['succeeded', 'failed', 'dead', 'postponed'] as const;
/**
 * How a claimed delivery ended in a round: sent (`succeeded`), tried and waiting again (`failed`),
 * without a try left (`dead`), or put back untried (`postponed`: its endpoint is paused or busy,
 * or its message is not written yet).
 */
export type DeliveryOutcome = (typeof ITEMS)[number];
/** Every value of `DeliveryOutcome`. */
export const DeliveryOutcomeItems: readonly [DeliveryOutcome, ...DeliveryOutcome[]] = ITEMS;
