import { secureShuffle } from "./fairRandom";
import { NO_ELIGIBLE_VIEWERS_MESSAGE, selectEligibleViewers } from "./draw";
import type { DrawOptions, Viewer } from "../types";

export interface ThreeDrawOrbAssignment {
  id: string;
  winner: Viewer;
}

export function createThreeDrawOrbAssignments(
  viewers: readonly Viewer[],
  previousWinners: readonly Viewer[],
  options: DrawOptions
): ThreeDrawOrbAssignment[] {
  const candidates = selectEligibleViewers(viewers, previousWinners, options);

  if (candidates.length === 0) {
    throw new Error(NO_ELIGIBLE_VIEWERS_MESSAGE);
  }

  const winnerCount = Math.min(5, candidates.length);
  const winners = secureShuffle(candidates).slice(0, winnerCount);

  return secureShuffle(winners).map((winner, index) => ({
    id: `three-draw-orb-${index}-${winner.userIdHash}`,
    winner,
  }));
}
