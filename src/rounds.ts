/** One round of a Chainlink feed. */
export interface FeedRound {
  roundId: bigint;
  answer: bigint;
  updatedAt: number;
}

export interface Feed {
  latest(): Promise<FeedRound>;
  /** Null for a round that does not exist. A read that fails throws. */
  round(roundId: bigint): Promise<FeedRound | null>;
}

/** The low 64 bits of a round id count the rounds of one phase of the feed; the high bits are the phase. */
const ROUND_MASK = (1n << 64n) - 1n;

/**
 * The round that was the price at `moment`: the latest one that was updated at or before it. guard()
 * asks for the round of exactly 30 minutes ago, to be sure that the rise it answers has lasted. The
 * rounds of a phase are consecutive and their times only grow, so it is a binary search: about ten
 * reads. Null when no round of the latest phase is that old, or a round on the way does not exist.
 */
export async function roundAt(feed: Feed, moment: number): Promise<bigint | null> {
  const latest = await feed.latest();
  if (latest.answer > 0n && latest.updatedAt <= moment) return latest.roundId;
  let low = (latest.roundId & ~ROUND_MASK) | 1n;
  let high = latest.roundId;
  const first = await feed.round(low);
  if (!first || first.answer <= 0n || first.updatedAt > moment) return null;
  // `low` was updated at or before the moment, `high` after it.
  while (high - low > 1n) {
    const middle = low + (high - low) / 2n;
    const round = await feed.round(middle);
    if (!round || round.answer <= 0n) return null;
    if (round.updatedAt <= moment) low = middle;
    else high = middle;
  }
  return low;
}
