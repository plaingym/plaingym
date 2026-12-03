// SPDX-License-Identifier: AGPL-3.0-only
import { listBoard, type BoardRenderer } from './leaderboard.page.js';

/** The Podium board: the List board stands in until it is drawn. */
export const podiumBoard: BoardRenderer = (input) => listBoard(input);
