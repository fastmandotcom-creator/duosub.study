import { describe, expect, it } from 'vitest';
import {
    BRIDGE_SPAWN_BACKOFF_MS,
    INITIAL_BRIDGE_SPAWN_STATE,
    recordBridgeSpawn,
    shouldAttemptBridgeSpawn,
} from './bridgeSpawnPolicy';

describe('bridge spawn policy', () => {
    it('attempts immediately on a cold start', () => {
        expect(shouldAttemptBridgeSpawn(INITIAL_BRIDGE_SPAWN_STATE, 1_000)).toBe(true);
    });

    it('waits for the ladder step before the next attempt', () => {
        const state = recordBridgeSpawn(INITIAL_BRIDGE_SPAWN_STATE, 1_000);
        expect(shouldAttemptBridgeSpawn(state, 2_000)).toBe(false);
        expect(shouldAttemptBridgeSpawn(state, 1_000 + BRIDGE_SPAWN_BACKOFF_MS[1]!)).toBe(true);
    });

    it('backs off further on every attempt', () => {
        let state = INITIAL_BRIDGE_SPAWN_STATE;
        let now = 1_000;
        const waits: number[] = [];
        for (let i = 0; i < BRIDGE_SPAWN_BACKOFF_MS.length; i += 1) {
            expect(shouldAttemptBridgeSpawn(state, now)).toBe(true);
            state = recordBridgeSpawn(state, now);
            const nextDelay = BRIDGE_SPAWN_BACKOFF_MS[i + 1];
            if (nextDelay !== undefined) {
                waits.push(nextDelay);
                now += nextDelay;
            }
        }
        expect(waits).toEqual([...BRIDGE_SPAWN_BACKOFF_MS.slice(1)]);
    });

    it('stops after the ladder is exhausted', () => {
        let state = INITIAL_BRIDGE_SPAWN_STATE;
        for (let i = 0; i < BRIDGE_SPAWN_BACKOFF_MS.length; i += 1) {
            state = recordBridgeSpawn(state, 0);
        }
        // Even a long time later: a crash loop must end, a manual retry resets it.
        expect(shouldAttemptBridgeSpawn(state, 10_000_000)).toBe(false);
    });
});
