// SPDX-License-Identifier: AGPL-3.0-only
import { listBoard, type BoardRenderer } from './leaderboard.page.js';

/** The Gym pulse board: the List board stands in until it is drawn. */
export const pulseBoard: BoardRenderer = (input) => listBoard(input);
