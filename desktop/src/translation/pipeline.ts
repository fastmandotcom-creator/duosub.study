import type { CaptionRow, TranslationState } from '../caption/captionEngine';
import type { Translator } from './types';

export interface PipelineHooks {
    onUpdate: (rowId: string, text: string, state: TranslationState) => void;
    debounceMs?: number;
    /** Parallel provider requests. Captions arrive in bursts and providers rate-limit. */
    maxConcurrent?: number;
    /** Retries of ONE translation after a transient failure (rate limit, network, 5xx). */
    maxRetries?: number;
    /** Delay before each retry; the last value repeats. */
    retryDelaysMs?: readonly number[];
}

interface Pending {
    row: CaptionRow;
    timer: ReturnType<typeof setTimeout> | null;
    generation: number;
    controller: AbortController | null;
    /** Retries already spent on this generation. */
    attempts: number;
}

const DEFAULT_RETRY_DELAYS_MS = [400, 1_200] as const;

/**
 * Is this failure worth retrying? A rate limit, a server error or a network
 * failure is; a bad key or a malformed request is not (retrying only wastes the
 * user's quota). Unknown errors get one chance - the caller sees a real error if
 * it persists.
 */
export function isRetryableTranslationError(error: unknown): boolean {
    if (!(error instanceof Error)) return true;
    if (error.name === 'AbortError') return false;
    const status = /HTTP (\d{3})/.exec(error.message)?.[1];
    if (status !== undefined) {
        const code = Number(status);
        return code === 429 || code >= 500;
    }
    return true;
}

/**
 * Debounced, cancellable, rate-limited translation of ASR utterances.
 *
 * - partials: translate after `debounceMs` of quiet, showing a streaming draft;
 * - finals: translate as soon as a slot is free, in arrival order;
 * - a changed source text invalidates the in-flight request (generation counter + AbortController);
 * - transient provider failures are retried with backoff, keeping the row "pending" (the
 *   reader sees "…", never the source text posing as a translation).
 */
export class TranslationPipeline {
    private readonly pending = new Map<string, Pending>();
    private readonly waiting: Array<{ rowId: string; generation: number }> = [];
    private readonly debounceMs: number;
    private readonly maxConcurrent: number;
    private readonly maxRetries: number;
    private readonly retryDelaysMs: readonly number[];
    private readonly onUpdate: PipelineHooks['onUpdate'];
    private generation = 0;
    private inFlight = 0;
    private translator: Translator | null;
    private targetLanguage: string;

    constructor(translator: Translator | null, targetLanguage: string, hooks: PipelineHooks) {
        this.translator = translator;
        this.targetLanguage = targetLanguage;
        this.onUpdate = hooks.onUpdate;
        this.debounceMs = hooks.debounceMs ?? 350;
        this.maxConcurrent = Math.max(1, hooks.maxConcurrent ?? 2);
        this.maxRetries = Math.max(0, hooks.maxRetries ?? 2);
        this.retryDelaysMs = hooks.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
    }

    configure(translator: Translator | null, targetLanguage: string): void {
        this.cancelAll();
        this.translator = translator;
        this.targetLanguage = targetLanguage;
    }

    schedule(row: CaptionRow): void {
        const translator = this.translator;
        // A disabled translator is a no-op, not an error. Never show "Lỗi" on a raw caption.
        if (translator === null || translator.id === 'none' || row.sourceText.trim() === '') return;
        const existing = this.pending.get(row.id);
        if (existing?.controller) existing.controller.abort();
        if (existing?.timer !== null && existing?.timer !== undefined) clearTimeout(existing.timer);

        const generation = ++this.generation;
        const controller = new AbortController();
        const entry: Pending = { row, timer: null, generation, controller, attempts: 0 };
        this.pending.set(row.id, entry);

        const run = () => {
            entry.timer = null;
            this.enqueue(entry, translator);
        };
        if (row.final) run();
        else entry.timer = setTimeout(run, this.debounceMs);
    }

    /** Starts now when a slot is free, otherwise keeps the order (a burst never floods the provider). */
    private enqueue(entry: Pending, translator: Translator): void {
        if (this.inFlight < this.maxConcurrent && this.waiting.length === 0) {
            this.run(entry, translator);
            return;
        }
        this.waiting.push({ rowId: entry.row.id, generation: entry.generation });
    }

    private drain(): void {
        const translator = this.translator;
        if (translator === null) return;
        while (this.inFlight < this.maxConcurrent && this.waiting.length > 0) {
            const next = this.waiting.shift();
            if (next === undefined) return;
            const entry = this.pending.get(next.rowId);
            // Superseded or cancelled while it waited: an old generation never runs.
            if (entry === undefined || entry.generation !== next.generation) continue;
            this.run(entry, translator);
        }
    }

    private run(entry: Pending, translator: Translator): void {
        this.inFlight += 1;
        void this.translate(entry, translator).finally(() => {
            this.inFlight -= 1;
            this.drain();
        });
    }

    /**
     * Drops the row's in-flight entry when `generation` is still the current one.
     *
     * Returns false when a newer schedule (or a cancel) already owns the row: that
     * attempt is stale and must not write anything. A settled row leaves the map -
     * it indexes IN-FLIGHT work, not every row the meeting ever produced.
     */
    private settle(rowId: string, generation: number): boolean {
        if (this.pending.get(rowId)?.generation !== generation) return false;
        this.pending.delete(rowId);
        return true;
    }

    private async translate(entry: Pending, translator: Translator): Promise<void> {
        const { row, generation } = entry;
        this.onUpdate(row.id, '', 'pending');
        try {
            const text = await translator.translate(
                {
                    text: row.sourceText,
                    sourceLanguage: row.language,
                    targetLanguage: this.targetLanguage,
                    signal: entry.controller?.signal,
                },
                (_delta, accumulated) => {
                    if (this.pending.get(row.id)?.generation === generation) {
                        this.onUpdate(row.id, accumulated, 'streaming');
                    }
                },
            );
            if (!this.settle(row.id, generation)) return;
            if (text === '') {
                this.onUpdate(row.id, '', 'error');
                return;
            }
            this.onUpdate(row.id, text, 'done');
        } catch (error) {
            // A newer schedule owns the row: its attempt decides the outcome.
            if (this.pending.get(row.id)?.generation !== generation) return;
            if (error instanceof Error && error.name === 'AbortError') {
                this.pending.delete(row.id);
                return;
            }
            if (entry.attempts < this.maxRetries && isRetryableTranslationError(error)) {
                entry.attempts += 1;
                const delay =
                    this.retryDelaysMs[Math.min(entry.attempts - 1, this.retryDelaysMs.length - 1)] ?? 0;
                await new Promise((resolve) => setTimeout(resolve, delay));
                // Cancelled or superseded during the wait: never resurrect it.
                if (this.pending.get(row.id)?.generation !== generation) return;
                await this.translate(entry, translator);
                return;
            }
            if (!this.settle(row.id, generation)) return;
            this.onUpdate(row.id, '', 'error');
        }
    }

    cancel(rowId: string): void {
        const entry = this.pending.get(rowId);
        if (entry?.timer !== null && entry?.timer !== undefined) clearTimeout(entry.timer);
        entry?.controller?.abort();
        this.pending.delete(rowId);
        const waitingAt = this.waiting.findIndex((item) => item.rowId === rowId);
        if (waitingAt !== -1) this.waiting.splice(waitingAt, 1);
    }

    cancelAll(): void {
        for (const id of [...this.pending.keys()]) this.cancel(id);
        this.waiting.length = 0;
    }
}
