import type {IngestPayload} from '@/types/cube';

import * as api from '@/services/api';
import {enqueuePayload, loadQueue, saveQueue} from '@/services/storage';
import {beforeEach, describe, expect, it, vi} from 'vitest';

const disk = vi.hoisted(() => ({
    values: new Map<string, string>(),
    parkNextQueueWrite: false,
    parked: null as null | (() => void),
}));

vi.mock('@tauri-apps/plugin-store', () => ({
    Store: {
        load: () =>
            Promise.resolve({
                get: (key: string) => {
                    const value = disk.values.get(key);
                    return Promise.resolve(value === undefined ? undefined : (JSON.parse(value) as unknown));
                },
                set: (key: string, value: unknown) => {
                    const write = () => disk.values.set(key, JSON.stringify(value));
                    if (key !== 'queue' || !disk.parkNextQueueWrite) {
                        write();
                        return Promise.resolve();
                    }
                    disk.parkNextQueueWrite = false;
                    return new Promise<void>((resolve) => {
                        disk.parked = () => {
                            write();
                            resolve();
                        };
                    });
                },
                save: () => Promise.resolve(),
            }),
    },
}));
vi.mock('@/services/api', async (importOriginal) => ({
    ...(await importOriginal<typeof api>()),
    postIngest: vi.fn<typeof api.postIngest>(() => Promise.resolve({status: 'created', id: 1})),
}));
vi.mock('@/services/auth', () => ({}));
vi.mock('@/services/cube', () => ({setTrayState: vi.fn<() => Promise<void>>(() => Promise.resolve())}));

const item = (power: number): IngestPayload => ({
    type: 'item',
    class: 'druid',
    slot: 'boots',
    item_power: power,
    affixes: [{name: 'Maximum Life', value: 450}],
});

const postIngest = vi.mocked(api.postIngest);
const unavailable = new api.ReliquaryError('ingest failed (503): Service Unavailable', 503);
const nextTask = () => new Promise((resolve) => setTimeout(resolve, 0));

async function cubeWith(queue: IngestPayload[]) {
    const {useCube} = await import('@/composables/useCube');
    await saveQueue(queue);
    return useCube();
}

beforeEach(() => {
    disk.parked = null;
    disk.parkNextQueueWrite = false;
    postIngest.mockReset().mockResolvedValue({status: 'created', id: 1});
});

describe('the queue', () => {
    it('keeps a payload queued while a drain is between its read and its write', async () => {
        const cube = await cubeWith([item(801)]);

        disk.parkNextQueueWrite = true;
        const drain = cube.drainQueue();
        await vi.waitFor(() => expect(disk.parked).not.toBeNull());
        const queued = enqueuePayload(item(900));
        await nextTask();
        disk.parked?.();
        await Promise.all([drain, queued]);

        expect(api.postIngest).toHaveBeenCalledTimes(1);
        expect(await loadQueue()).toEqual([item(900)]);
    });

    it('stays empty when a drain starts while Empty is writing', async () => {
        const cube = await cubeWith([item(801)]);
        postIngest.mockRejectedValueOnce(unavailable);

        disk.parkNextQueueWrite = true;
        const emptied = cube.clearQueue();
        await vi.waitFor(() => expect(disk.parked).not.toBeNull());
        const drain = cube.drainQueue();
        await nextTask();
        disk.parked?.();
        await Promise.all([emptied, drain]);

        expect(await loadQueue()).toEqual([]);
    });

    it('stays empty when Empty lands while a drain is sending, and keeps a capture queued after it', async () => {
        const cube = await cubeWith([item(801)]);
        const sending: {fail?: (err: unknown) => void} = {};
        postIngest.mockReturnValueOnce(
            new Promise((_resolve, reject) => {
                sending.fail = reject;
            }),
        );

        const drain = cube.drainQueue();
        await vi.waitFor(() => expect(postIngest).toHaveBeenCalledTimes(1));
        let emptied = false;
        const empty = cube.clearQueue().then(() => {
            emptied = true;
        });
        await nextTask();
        expect(emptied).toBe(true);
        await enqueuePayload(item(900));
        sending.fail?.(unavailable);
        await Promise.all([drain, empty]);

        expect(await loadQueue()).toEqual([item(900)]);
        expect(cube.state.queueLength).toBe(1);
    });
});
