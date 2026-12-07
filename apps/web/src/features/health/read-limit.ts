// SPDX-License-Identifier: AGPL-3.0-only
import { abortWithin } from '../settings/gym-settings.js';

/**
 * The signal for a System health read: the query's own, plus a time limit. A read with no answer by then fails, well
 * past the server's own 5 second limit on each tile. Actions have no limit.
 */
export const healthReadSignal = (signal: AbortSignal) => abortWithin(signal, 15_000);
