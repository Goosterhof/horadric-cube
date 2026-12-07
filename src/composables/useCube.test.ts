import type {AspectCatalogEntry, CubeSettings, IngestPayload, IngestResult} from '@/types/cube';

import * as api from '@/services/api';
import {captureAndOcr} from '@/services/cube';
import {enqueuePayload, type snapshotQueue, type updateQueue} from '@/services/storage';
import {DEFAULT_SETTINGS} from '@/types/cube';
import {beforeEach, describe, expect, it, vi} from 'vitest';

import catalogAnswer from '../services/catalog.fixture.json';

const queue = vi.hoisted(() => ({items: [] as unknown[], emptied: 0}));

vi.mock('@/services/api', async (importOriginal) => ({
    ...(await importOriginal<typeof api>()),
    postIngest: vi.fn<typeof api.postIngest>(() => Promise.resolve({status: 'created', id: 1})),
    fetchAspectCatalog: vi.fn<typeof api.fetchAspectCatalog>(),
}));
vi.mock('@/services/auth', () => ({}));
vi.mock('@/services/cube', () => ({
    captureAndOcr: vi.fn<typeof captureAndOcr>(),
    setTrayState: vi.fn<() => Promise<void>>(() => Promise.resolve()),
    rebindHotkey: vi.fn<() => Promise<void>>(() => Promise.resolve()),
    currentHotkey: vi.fn<() => Promise<string | null>>(() => Promise.resolve('Ctrl+Shift+H')),
}));
vi.mock('@/services/storage', () => ({
    enqueuePayload: vi.fn<typeof enqueuePayload>((payload) => {
        queue.items.push(structuredClone(payload));
        return Promise.resolve();
    }),
    loadQueue: vi.fn<() => Promise<IngestPayload[]>>(() =>
        Promise.resolve(structuredClone(queue.items) as IngestPayload[]),
    ),
    saveQueue: vi.fn<(next: IngestPayload[]) => Promise<void>>((next) => {
        queue.items = structuredClone(next);
        return Promise.resolve();
    }),
    clearQueue: vi.fn<() => Promise<void>>(() => {
        queue.items = [];
        queue.emptied += 1;
        return Promise.resolve();
    }),
    snapshotQueue: vi.fn<typeof snapshotQueue>(() =>
        Promise.resolve({queue: structuredClone(queue.items) as IngestPayload[], emptied: queue.emptied}),
    ),
    updateQueue: vi.fn<typeof updateQueue>((change, since) => {
        if (since?.emptied === queue.emptied || since === undefined) {
            queue.items = structuredClone(change(structuredClone(queue.items) as IngestPayload[]));
        }
        return Promise.resolve(structuredClone(queue.items) as IngestPayload[]);
    }),
    saveSettings: vi.fn<() => Promise<void>>(() => Promise.resolve()),
    saveCatalog: vi.fn<() => Promise<void>>(() => Promise.resolve()),
}));

const BACKEND = 'http://127.0.0.1:8000';
const CATALOG = catalogAnswer.data as AspectCatalogEntry[];
const ITEM_TEXT = [
    'Ashen Wanderer Helm',
    'Legendary Helm',
    'Necromancer',
    'Item Power: 800',
    '+6.0% Critical Strike Chance',
].join('\n');
const CLASSLESS_ITEM_TEXT = ITEM_TEXT.replace('Necromancer\n', '');
const ASPECT_TEXT = [
    'Aspect of the Cinder Tithe',
    'Barbarian',
    'Codex Power',
    'At 40 Cinders.',
    'Can be imprinted on Gloves',
].join('\n');

const item = (power: number): IngestPayload => ({
    type: 'item',
    class: 'druid',
    slot: 'boots',
    item_power: power,
    affixes: [{name: 'Maximum Life', value: 450}],
});
const OLD_SHAPE_ITEM = {
    type: 'item',
    class: 'druid',
    slot: 'boots',
    itemPower: 700,
    affixes: [{name: 'Maximum Life', value: '+450'}],
};

const postIngest = vi.mocked(api.postIngest);
const fetchAspectCatalog = vi.mocked(api.fetchAspectCatalog);

function held<T>(): {promise: Promise<T>; settle: (value: T) => void; refuse: (err: unknown) => void} {
    const hands: {settle?: (value: T) => void; refuse?: (err: unknown) => void} = {};
    const promise = new Promise<T>((resolve, reject) => {
        hands.settle = resolve;
        hands.refuse = reject;
    });
    return {promise, settle: (value) => hands.settle?.(value), refuse: (err) => hands.refuse?.(err)};
}

function refusal(status: number, message = 'Server Error'): api.ReliquaryError {
    return new api.ReliquaryError(`ingest failed (${status}): ${message}`, status);
}

async function cubeWith(settings: Partial<CubeSettings> = {}) {
    vi.resetModules();
    const {useCube} = await import('@/composables/useCube');
    const cube = useCube();
    await cube.updateSettings({...DEFAULT_SETTINGS, backendUrl: BACKEND, ...settings});
    fetchAspectCatalog.mockResolvedValueOnce(CATALOG);
    await cube.refreshCatalog();
    cube.state.authenticated = true;
    return cube;
}

async function capture(cube: Awaited<ReturnType<typeof cubeWith>>, text: string) {
    vi.mocked(captureAndOcr).mockResolvedValueOnce({rawText: text, elapsedMs: 1, pngPath: ''});
    await cube.runCapture();
    return cube.captureLog.value[0];
}

function sentPowers(): unknown[] {
    return postIngest.mock.calls.map(([, p]) => (p.type === 'item' ? p.item_power : p.imprint.aspect_id));
}

beforeEach(() => {
    vi.clearAllMocks();
    queue.items = [];
});

describe('a capture whose tooltip names no class', () => {
    it('is neither sent nor queued without a class setting, and asks for the class', async () => {
        const cube = await cubeWith({diabloClass: null});
        const entry = await capture(cube, CLASSLESS_ITEM_TEXT);

        expect(postIngest).not.toHaveBeenCalled();
        expect(enqueuePayload).not.toHaveBeenCalled();
        expect(entry.error).toMatch(/pick your class in Settings/);
        expect(cube.lastError.value).toMatch(/pick your class in Settings/);
    });

    it('is sent with the class setting', async () => {
        await capture(await cubeWith({diabloClass: 'paladin'}), CLASSLESS_ITEM_TEXT);

        expect(postIngest).toHaveBeenCalledWith(BACKEND, expect.objectContaining({class: 'paladin'}));
    });
});

describe('a capture the backend refuses', () => {
    it.each([400, 422])("is not queued after a %i, and shows the backend's reason", async (status) => {
        postIngest.mockRejectedValueOnce(refusal(status, 'The slot field is required.'));
        const cube = await cubeWith();
        const entry = await capture(cube, ITEM_TEXT);

        expect(enqueuePayload).not.toHaveBeenCalled();
        expect(entry.error).toBe(`ingest failed (${status}): The slot field is required. — not queued`);
        expect(cube.lastError.value).toBe(entry.error);
    });

    it.each([403, 404, 405])('is queued after a %i, and says where the request went', async (status) => {
        postIngest.mockRejectedValueOnce(refusal(status, 'Not Found'));
        const cube = await cubeWith();
        const entry = await capture(cube, ITEM_TEXT);

        expect(queue.items).toHaveLength(1);
        expect(cube.state.authenticated).toBe(true);
        expect(entry.error).toBe(
            `ingest failed (${status}): Not Found — the backend refused the request or isn't at ${BACKEND}; queued`,
        );
    });

    it.each([408, 409, 429, 500, 503])('is queued for a retry after a %i', async (status) => {
        postIngest.mockRejectedValueOnce(refusal(status));
        const cube = await cubeWith();
        await capture(cube, ITEM_TEXT);

        expect(queue.items).toHaveLength(1);
        expect(cube.state.queueLength).toBe(1);
    });

    it('is not queued after a 401, and marks the Cube unauthenticated', async () => {
        postIngest.mockRejectedValueOnce(refusal(401));
        const cube = await cubeWith();
        await capture(cube, ITEM_TEXT);

        expect(queue.items).toHaveLength(0);
        expect(cube.state.authenticated).toBe(false);
    });
});

describe('an aspect the backend answers with a server error', () => {
    it('is dropped when the catalog, read again, no longer holds it', async () => {
        postIngest.mockRejectedValueOnce(refusal(500));
        const cube = await cubeWith();
        fetchAspectCatalog.mockResolvedValueOnce(CATALOG.filter((e) => e.aspect_id !== 'Legendary_Barb_901'));
        const entry = await capture(cube, ASPECT_TEXT);

        expect(fetchAspectCatalog).toHaveBeenCalledTimes(2);
        expect(queue.items).toHaveLength(0);
        expect(entry.error).toBe(
            "ingest failed (500): Server Error; aspect Legendary_Barb_901 isn't in the aspect catalog — not queued",
        );
    });

    it('is queued for a retry when the catalog still holds it', async () => {
        postIngest.mockRejectedValueOnce(refusal(500));
        const cube = await cubeWith();
        fetchAspectCatalog.mockResolvedValueOnce(CATALOG);
        await capture(cube, ASPECT_TEXT);

        expect(queue.items).toHaveLength(1);
    });
});

describe('draining the queue', () => {
    it('goes on past a payload that fails for now, and drops what the backend can never take', async () => {
        queue.items = [OLD_SHAPE_ITEM, item(801), item(802), item(803)];
        postIngest
            .mockRejectedValueOnce(refusal(503))
            .mockRejectedValueOnce(refusal(422, 'The slot field is required.'));
        const cube = await cubeWith();
        await cube.drainQueue();

        expect(sentPowers()).toEqual([801, 802, 803]);
        expect(queue.items).toEqual([item(801)]);
        expect(cube.state.queueLength).toBe(1);
        expect(cube.lastError.value).toBe(
            "dropped 2 queued capture(s) the backend can't accept; last: ingest failed (422): The slot field is required.",
        );
    });

    it.each([400, 422])('drops a payload refused with a %i, and sends the one behind it', async (status) => {
        queue.items = [item(801), item(802)];
        postIngest.mockRejectedValueOnce(refusal(status, 'The slot field is required.'));
        const cube = await cubeWith();
        await cube.drainQueue();

        expect(sentPowers()).toEqual([801, 802]);
        expect(queue.items).toEqual([]);
    });

    it.each([403, 404, 405])('stops at a %i and keeps the rest, still authenticated', async (status) => {
        queue.items = [item(801), item(802)];
        postIngest.mockRejectedValueOnce(refusal(status, 'Not Found'));
        const cube = await cubeWith();
        await cube.drainQueue();

        expect(sentPowers()).toEqual([801]);
        expect(queue.items).toEqual([item(801), item(802)]);
        expect(cube.state.authenticated).toBe(true);
        expect(cube.lastError.value).toBe(
            `queue kept: ingest failed (${status}): Not Found — the backend refused the request or isn't at ${BACKEND}`,
        );
    });

    it('keeps a payload that got a 409, and sends the one behind it', async () => {
        queue.items = [item(801), item(802)];
        postIngest.mockRejectedValueOnce(refusal(409, 'Conflict'));
        const cube = await cubeWith();
        await cube.drainQueue();

        expect(sentPowers()).toEqual([801, 802]);
        expect(queue.items).toEqual([item(801)]);
    });

    it('stops at a 401 and keeps the rest', async () => {
        queue.items = [item(801), item(802)];
        postIngest.mockRejectedValueOnce(refusal(401));
        const cube = await cubeWith();
        await cube.drainQueue();

        expect(sentPowers()).toEqual([801]);
        expect(queue.items).toEqual([item(801), item(802)]);
        expect(cube.state.authenticated).toBe(false);
    });

    it('runs once when asked twice, and keeps what a capture queued meanwhile', async () => {
        queue.items = [item(801)];
        const landing = held<IngestResult>();
        postIngest.mockReturnValueOnce(landing.promise);
        const cube = await cubeWith();
        const first = cube.drainQueue();
        const second = cube.drainQueue();
        await vi.waitFor(() => expect(postIngest).toHaveBeenCalledTimes(1));
        await enqueuePayload(item(900));
        landing.settle({status: 'created', id: 1});
        await Promise.all([first, second]);

        expect(sentPowers()).toEqual([801]);
        expect(queue.items).toEqual([item(900)]);
    });

    it('lets an emptied queue stay empty when a drain was running', async () => {
        queue.items = [item(801)];
        const landing = held<IngestResult>();
        postIngest.mockReturnValueOnce(landing.promise);
        const cube = await cubeWith();
        const drain = cube.drainQueue();
        await vi.waitFor(() => expect(postIngest).toHaveBeenCalledTimes(1));
        const cleared = cube.clearQueue();
        landing.refuse(refusal(503));
        await Promise.all([drain, cleared]);

        expect(queue.items).toEqual([]);
    });
});
