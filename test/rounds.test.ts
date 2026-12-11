import { describe, expect, it } from "vitest";
import { roundAt, type Feed, type FeedRound } from "../src/rounds.js";

const PHASE = 5n << 64n;
const at = (n: number): bigint => PHASE | BigInt(n);

/** A feed of rounds `first` to `last`, updated every 10 minutes from `start`. */
function feed(first: number, last: number, start: number): Feed & { reads: number } {
  const rounds = new Map<bigint, FeedRound>();
  for (let n = first; n <= last; n++) {
    rounds.set(at(n), {
      roundId: at(n),
      answer: 2_000_00000000n,
      updatedAt: start + (n - first) * 600,
    });
  }
  const result = {
    reads: 0,
    latest: async () => rounds.get(at(last))!,
    round: async (id: bigint) => {
      result.reads++;
      return rounds.get(id) ?? null;
    },
  };
  return result;
}

describe("roundAt", () => {
  // Rounds 1 to 20 at 1000, 1600, ... 12400.
  const f = () => feed(1, 20, 1000);

  it("is the latest round when it is not newer than the moment", async () => {
    expect(await roundAt(f(), 12400)).toBe(at(20));
    expect(await roundAt(f(), 20000)).toBe(at(20));
  });

  it("is the latest round that was updated at or before the moment", async () => {
    expect(await roundAt(f(), 12399)).toBe(at(19));
    expect(await roundAt(f(), 5200)).toBe(at(8));
    expect(await roundAt(f(), 5199)).toBe(at(7));
    expect(await roundAt(f(), 1000)).toBe(at(1));
  });

  it("is null when no round is that old", async () => {
    expect(await roundAt(f(), 999)).toBeNull();
  });

  it("finds the round of a long phase in about ten reads", async () => {
    const long = feed(1, 5000, 0);
    // Round n was updated at (n - 1) * 600: the one before the moment 600 * 1233 + 5 is round 1234.
    expect(await roundAt(long, 600 * 1233 + 5)).toBe(at(1234));
    expect(long.reads).toBeLessThanOrEqual(15);
  });

  it("is null when a round on the way does not exist, or has no price", async () => {
    const holes = f();
    const original = holes.round;
    holes.round = async (id) => (id === at(10) ? null : original(id));
    expect(await roundAt(holes, 5200)).toBeNull();
    const noPrice = f();
    const read = noPrice.round;
    noPrice.round = async (id) => {
      const round = await read(id);
      return round && id === at(10) ? { ...round, answer: 0n } : round;
    };
    expect(await roundAt(noPrice, 5200)).toBeNull();
  });

  it("does not hide a read that fails as a round that is missing", async () => {
    const broken = f();
    broken.round = async () => {
      throw new Error("down");
    };
    await expect(roundAt(broken, 5200)).rejects.toThrow("down");
  });
});
