/**
 * Bounded automatic restarts of the bridge this app supervises.
 *
 * If the bridge dies mid-meeting the app should bring it back without making
 * the user restart anything. Unbounded retries would be a crash loop, so
 * attempts follow a fixed backoff ladder, and any successful health check
 * resets the ladder (a bridge that came back gets a fresh budget).
 *
 * Pure on purpose: the store only wires it.
 */
export interface BridgeSpawnState {
    /** Spawn attempts since the last successful health check. */
    attempts: number;
    /** Epoch ms of the last spawn attempt (0 = never). */
    lastAttemptAt: number;
}

export const INITIAL_BRIDGE_SPAWN_STATE: BridgeSpawnState = { attempts: 0, lastAttemptAt: 0 };

/** Wait before attempt N (index attempts). The last step repeats once exhausted. */
export const BRIDGE_SPAWN_BACKOFF_MS = [0, 5_000, 15_000, 60_000, 300_000] as const;

/** True while the ladder allows one more attempt at `now`. */
export function shouldAttemptBridgeSpawn(state: BridgeSpawnState, now: number): boolean {
    if (state.attempts >= BRIDGE_SPAWN_BACKOFF_MS.length) {
        return false;
    }
    const delay = BRIDGE_SPAWN_BACKOFF_MS[state.attempts] ?? 0;
    return now - state.lastAttemptAt >= delay;
}

/** The state after one attempt at `now`. */
export function recordBridgeSpawn(state: BridgeSpawnState, now: number): BridgeSpawnState {
    return { attempts: state.attempts + 1, lastAttemptAt: now };
}
