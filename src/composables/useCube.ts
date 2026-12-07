// Single composable for the Cube's reactive state.
//
// The Cube is small enough that one composable can carry settings, catalog,
// queue, capture log, and orchestration without sprouting Pinia. If the
// surface ever outgrows this, split per-concern.

import type {
    AspectCatalogEntry,
    CaptureLogEntry,
    CatalogCache,
    CubeSettings,
    IngestPayload,
    IngestResult,
    TrayState,
} from '@/types/cube';

import {
    buildIngestPayload,
    failureKind,
    fetchAspectCatalog,
    postIngest,
    ReliquaryError,
    unsendable,
} from '@/services/api';
import {clearToken, getToken, storeToken} from '@/services/auth';
import {captureAndOcr, currentHotkey, onHotkeyFired, rebindHotkey, setTrayState} from '@/services/cube';
import {parseTooltip} from '@/services/parser';
import {
    clearQueue,
    enqueuePayload,
    isCatalogStale,
    loadCatalog,
    loadQueue,
    loadSettings,
    saveCatalog,
    saveSettings,
    snapshotQueue,
    updateQueue,
} from '@/services/storage';
import {computed, onMounted, onUnmounted, reactive, ref, type Ref} from 'vue';

const MAX_LOG_ENTRIES = 50;

interface CubeState {
    initialized: boolean;
    trayState: TrayState;
    settings: CubeSettings;
    catalog: AspectCatalogEntry[];
    catalogFetchedAt: string | null;
    queueLength: number;
    hotkey: string | null;
    authenticated: boolean;
    authenticatedAt: string | null;
}

const state = reactive<CubeState>({
    initialized: false,
    trayState: 'idle',
    settings: {
        backendUrl: 'https://horadrim.zmuuzn.nl',
        hotkey: 'Ctrl+Shift+H',
        region: {x: 0, y: 0, width: 0, height: 0, psm: 6},
        presetId: 'ultrawide-3440',
        autoStart: false,
        diabloClass: null,
    },
    catalog: [],
    catalogFetchedAt: null,
    queueLength: 0,
    hotkey: null,
    authenticated: false,
    authenticatedAt: null,
});

const captureLog: Ref<CaptureLogEntry[]> = ref([]);
const lastError = ref<string | null>(null);
const isCapturing = ref(false);

let unlistenHotkey: (() => void) | null = null;
let initPromise: Promise<void> | null = null;

async function initialize(): Promise<void> {
    if (initPromise) return initPromise;
    initPromise = (async () => {
        state.settings = await loadSettings();
        state.queueLength = (await loadQueue()).length;
        state.hotkey = await currentHotkey();

        const cache = await loadCatalog();
        if (cache) {
            state.catalog = cache.entries;
            state.catalogFetchedAt = cache.fetchedAt;
        }
        if (isCatalogStale(cache)) {
            // Refresh in the background; failure is non-fatal — the previous cache,
            // even if stale, still powers parser → catalog matching.
            void refreshCatalog().catch((err) => console.warn('catalog refresh failed', err));
        }

        const token = await getToken();
        state.authenticated = token !== null;
        state.authenticatedAt = token !== null ? new Date().toISOString() : null;

        // Wire the global hotkey to the capture pipeline.
        unlistenHotkey = await onHotkeyFired(() => {
            void runCapture();
        });

        state.initialized = true;
        void setTrayState('idle');
    })();
    return initPromise;
}

function isServerError(err: unknown): boolean {
    return err instanceof ReliquaryError && (err.status ?? 0) >= 500;
}

type FailureOutcome =
    | {kind: 'auth'}
    | {kind: 'retry'}
    | {kind: 'halt'; reason: string}
    | {kind: 'drop'; reason: string};

// Judges a failed send. A 401 isn't retried with the same broken bearer, and a
// request the backend's URL refused isn't sent again until a later drain. For a
// server error on an aspect, the catalog is read again once: an aspect the
// backend no longer holds is dropped, not retried.
function failureJudge(): (payload: IngestPayload, err: unknown) => Promise<FailureOutcome> {
    let recheck: Promise<void> | null = null;
    return async (payload, err) => {
        const message = err instanceof Error ? err.message : String(err);
        const kind = failureKind(err);
        if (kind === 'auth') return {kind: 'auth'};
        if (kind === 'refused') return {kind: 'drop', reason: message};
        if (kind === 'misdirected') {
            return {
                kind: 'halt',
                reason: `${message} — the backend refused the request or isn't at ${state.settings.backendUrl}`,
            };
        }
        if (payload.type === 'aspect' && isServerError(err)) {
            recheck ??= refreshCatalog().catch(() => undefined);
            await recheck;
            const missing = unsendable(payload, state.catalog);
            if (missing.length > 0) return {kind: 'drop', reason: `${message}; ${missing.join(', ')}`};
        }
        return {kind: 'retry'};
    };
}

async function attemptIngest(payload: IngestPayload, entry: CaptureLogEntry): Promise<void> {
    try {
        const ingestResult = await postIngest(state.settings.backendUrl, payload);
        entry.result = ingestResult;
        entry.state = 'success';
        state.trayState = 'success';
        await setTrayState('success').catch(() => undefined);
        void drainQueue();
    } catch (err) {
        const outcome = await failureJudge()(payload, err);
        entry.error = err instanceof Error ? err.message : String(err);
        if (outcome.kind === 'auth') {
            state.authenticated = false;
        } else if (outcome.kind === 'retry' || outcome.kind === 'halt') {
            await enqueuePayload(payload);
            state.queueLength = (await loadQueue()).length;
            if (outcome.kind === 'halt') entry.error = `${outcome.reason}; queued`;
        } else {
            entry.error = `${outcome.reason} — not queued`;
        }
        entry.state = 'error';
        state.trayState = 'error';
        await setTrayState('error').catch(() => undefined);
        lastError.value = entry.error;
    }
}

async function runCapture(): Promise<void> {
    if (isCapturing.value) {
        // Coalesce double-presses — capture-while-capturing produces noise.
        return;
    }
    isCapturing.value = true;
    state.trayState = 'capturing';
    await setTrayState('capturing').catch(() => undefined);

    const entry: CaptureLogEntry = {
        id: crypto.randomUUID(),
        capturedAt: new Date().toISOString(),
        state: 'capturing',
        rawText: '',
    };
    pushLog(entry);

    try {
        const result = await captureAndOcr(state.settings.region);
        entry.rawText = result.rawText;
        entry.elapsedMs = result.elapsedMs;

        const parsed = parseTooltip(result.rawText);
        if (!parsed) {
            entry.state = 'error';
            entry.error = 'the parser could not classify this tooltip';
            state.trayState = 'error';
            await setTrayState('error').catch(() => undefined);
            lastError.value = entry.error;
            return;
        }
        entry.parsed = parsed;

        const built = buildIngestPayload(parsed, state.catalog, state.settings.diabloClass);
        if ('unsent' in built) {
            entry.state = 'error';
            entry.error = built.unsent;
            state.trayState = 'error';
            await setTrayState('error').catch(() => undefined);
            lastError.value = entry.error;
            return;
        }

        entry.payload = built.payload;
        await attemptIngest(built.payload, entry);
    } catch (err) {
        entry.state = 'error';
        entry.error = err instanceof Error ? err.message : String(err);
        state.trayState = 'error';
        await setTrayState('error').catch(() => undefined);
        lastError.value = entry.error;
    } finally {
        isCapturing.value = false;
        // Revert tray to idle after a brief celebration interval.
        setTimeout(() => {
            if (!isCapturing.value) {
                state.trayState = 'idle';
                void setTrayState('idle').catch(() => undefined);
            }
        }, 1200);
    }
}

function pushLog(entry: CaptureLogEntry): void {
    captureLog.value.unshift(entry);
    if (captureLog.value.length > MAX_LOG_ENTRIES) {
        captureLog.value.length = MAX_LOG_ENTRIES;
    }
}

async function refreshCatalog(): Promise<void> {
    const entries = await fetchAspectCatalog(state.settings.backendUrl);
    const cache: CatalogCache = {fetchedAt: new Date().toISOString(), entries};
    await saveCatalog(cache);
    state.catalog = entries;
    state.catalogFetchedAt = cache.fetchedAt;
}

let draining: Promise<void> | null = null;

// One drain at a time: a second call while one runs waits on the same drain.
function drainQueue(): Promise<void> {
    draining ??= drainOnce().finally(() => {
        draining = null;
    });
    return draining;
}

// Sends one queued payload, and says what the drain does with it.
async function sendQueued(
    payload: IngestPayload,
    judge: ReturnType<typeof failureJudge>,
): Promise<FailureOutcome | {kind: 'sent'}> {
    const missing = unsendable(payload, state.catalog);
    if (missing.length > 0) return {kind: 'drop', reason: missing.join(', ')};
    return postIngest(state.settings.backendUrl, payload).then(
        () => ({kind: 'sent'}) as const,
        (err: unknown) => judge(payload, err),
    );
}

interface DrainTally {
    kept: IngestPayload[];
    dropped: number;
    lastDrop: string;
    halted: string;
}

// Sends the queue oldest first. A payload that fails in a way a retry can fix
// stays queued and the drain goes on past it; one the backend can never accept
// leaves the queue. A 401, 403, 404 or 405 stops the drain and keeps the rest.
async function sendAll(queue: IngestPayload[]): Promise<DrainTally> {
    const judge = failureJudge();
    const tally: DrainTally = {kept: [], dropped: 0, lastDrop: '', halted: ''};
    for (const [i, payload] of queue.entries()) {
        const outcome = await sendQueued(payload, judge);
        if (outcome.kind === 'auth' || outcome.kind === 'halt') {
            if (outcome.kind === 'auth') state.authenticated = false;
            else tally.halted = outcome.reason;
            tally.kept.push(...queue.slice(i));
            break;
        }
        if (outcome.kind === 'retry') tally.kept.push(payload);
        if (outcome.kind === 'drop') {
            tally.dropped += 1;
            tally.lastDrop = outcome.reason;
        }
    }
    return tally;
}

async function drainOnce(): Promise<void> {
    const snapshot = await snapshotQueue();
    const {queue} = snapshot;
    if (queue.length === 0) return;

    const {kept, dropped, lastDrop, halted} = await sendAll(queue);

    // Keep what a capture queued while this drain ran.
    const remaining = await updateQueue((now) => [...kept, ...now.slice(queue.length)], snapshot);
    state.queueLength = remaining.length;
    const told = [
        dropped > 0 ? `dropped ${dropped} queued capture(s) the backend can't accept; last: ${lastDrop}` : '',
        halted ? `queue kept: ${halted}` : '',
    ].filter(Boolean);
    if (told.length > 0) lastError.value = told.join('; ');
}

async function updateSettings(partial: Partial<CubeSettings>): Promise<void> {
    state.settings = {...state.settings, ...partial};
    await saveSettings(state.settings);
    if (partial.hotkey && partial.hotkey !== state.hotkey) {
        await rebindHotkey(partial.hotkey);
        state.hotkey = await currentHotkey();
    }
}

async function authenticate(token: string): Promise<void> {
    await storeToken(token.trim());
    state.authenticated = true;
    state.authenticatedAt = new Date().toISOString();
    // First refresh after auth — many catalog requests are public, but the
    // post-auth refresh confirms the token is live before the player triggers
    // their first capture.
    await refreshCatalog().catch(() => undefined);
}

async function deauthenticate(): Promise<void> {
    await clearToken();
    state.authenticated = false;
    state.authenticatedAt = null;
}

async function manualSyncCatalog(): Promise<void> {
    await refreshCatalog();
}

async function manualDrainQueue(): Promise<IngestResult[] | null> {
    await drainQueue();
    return null;
}

async function manualClearQueue(): Promise<void> {
    await clearQueue();
    state.queueLength = 0;
}

export function useCube() {
    onMounted(() => {
        void initialize();
    });
    onUnmounted(() => {
        if (unlistenHotkey) {
            unlistenHotkey();
            unlistenHotkey = null;
        }
    });

    const catalogCount = computed(() => state.catalog.length);

    return {
        state,
        captureLog,
        lastError,
        isCapturing,
        catalogCount,
        runCapture,
        refreshCatalog: manualSyncCatalog,
        drainQueue: manualDrainQueue,
        clearQueue: manualClearQueue,
        updateSettings,
        authenticate,
        deauthenticate,
    };
}
