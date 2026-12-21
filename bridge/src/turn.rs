//! Speaker turns: a derived grouping of consecutive final utterances by the same voice.
//!
//! Two units must never be confused:
//! - an **utterance** is what the ASR/VAD produced (one `segment_id`) — emitted immediately;
//! - a **turn** is a stretch of conversation by one speaker (many utterances, one `turn` id) —
//!   what a reader wants to see as one block ("Speaker 1: câu 1, câu 2, câu 3…").
//!
//! Turns are assigned on the bridge so the desktop and the extension group identically, and
//! they are purely additive on the wire: every segment keeps its own id and text, so a client
//! that ignores `turn` behaves exactly as before. Nothing waits for a turn to close.

/// Silence between two utterances of the same speaker that still counts as one turn.
/// 1.5 s sits above normal sentence pauses (~0.3–0.7 s) and below a real speaker change,
/// so a person continuing after a breath stays together while a handover splits.
pub const TURN_GAP_MS: u64 = 1_500;

/// Hard cap on one turn: a filibuster must not grow a single row without bound.
pub const TURN_MAX_MS: u64 = 45_000;

#[derive(Debug)]
struct OpenTurn {
    id: u64,
    key: String,
    t0: u64,
    t1: u64,
}

/// Assigns monotonically increasing turn ids to final utterances.
#[derive(Debug)]
pub struct TurnTracker {
    next_id: u64,
    current: Option<OpenTurn>,
}

impl TurnTracker {
    pub fn new() -> Self {
        Self {
            next_id: 1,
            current: None,
        }
    }

    /// Observes one FINAL utterance spanning `[t0, t1]` ms for `key` (source + speaker) and
    /// returns the turn it belongs to. A turn continues while the key, the silence gap and the
    /// total duration all stay within bounds; otherwise a new turn starts.
    pub fn observe(&mut self, key: &str, t0: u64, t1: u64) -> u64 {
        let continues = self.current.as_ref().is_some_and(|turn| {
            turn.key == key
                && t0.saturating_sub(turn.t1) <= TURN_GAP_MS
                && t1.saturating_sub(turn.t0) <= TURN_MAX_MS
        });
        if continues {
            let turn = self.current.as_mut().expect("checked above");
            // Utterances can arrive slightly out of order across streams: never move the end back.
            turn.t1 = turn.t1.max(t1);
            return turn.id;
        }
        let id = self.next_id;
        self.next_id += 1;
        self.current = Some(OpenTurn {
            id,
            key: key.to_owned(),
            t0,
            t1,
        });
        id
    }
}

impl Default for TurnTracker {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn consecutive_utterances_of_one_speaker_share_a_turn() {
        let mut tracker = TurnTracker::new();
        assert_eq!(tracker.observe("system:spk0", 0, 2_000), 1);
        assert_eq!(tracker.observe("system:spk0", 2_300, 5_000), 1);
        assert_eq!(tracker.observe("system:spk0", 5_400, 9_000), 1);
    }

    #[test]
    fn a_long_pause_starts_a_new_turn_even_for_the_same_speaker() {
        let mut tracker = TurnTracker::new();
        assert_eq!(tracker.observe("system:spk0", 0, 2_000), 1);
        assert_eq!(
            tracker.observe("system:spk0", 2_000 + TURN_GAP_MS + 1, 6_000),
            2
        );
    }

    #[test]
    fn a_speaker_change_starts_a_new_turn() {
        let mut tracker = TurnTracker::new();
        assert_eq!(tracker.observe("system:spk0", 0, 2_000), 1);
        assert_eq!(tracker.observe("system:spk1", 2_200, 4_000), 2);
        assert_eq!(tracker.observe("system:spk0", 4_200, 6_000), 3);
    }

    #[test]
    fn a_source_change_starts_a_new_turn() {
        let mut tracker = TurnTracker::new();
        assert_eq!(tracker.observe("system:spk0", 0, 2_000), 1);
        assert_eq!(tracker.observe("microphone:single", 2_100, 3_000), 2);
    }

    #[test]
    fn a_turn_is_capped_in_duration() {
        let mut tracker = TurnTracker::new();
        assert_eq!(tracker.observe("system:spk0", 0, 10_000), 1);
        assert_eq!(tracker.observe("system:spk0", 10_000, TURN_MAX_MS + 1), 2);
    }

    #[test]
    fn ids_are_unique_and_monotonic_across_many_turns() {
        let mut tracker = TurnTracker::new();
        let ids: Vec<u64> = (0..10)
            .map(|i| tracker.observe("system:spk0", i * 5_000, i * 5_000 + 1_000))
            .collect();
        assert_eq!(ids, (1..=10).collect::<Vec<_>>());
    }
}
