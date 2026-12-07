import type {IngestPayload} from '@/types/cube';

import * as api from '@/services/api';
import {enqueuePayload, loadQueue, saveQueue} from '@/services/storage';
import {describe, expect, it, vi} from 'vitest';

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

describe('the queue', () => {
    it('keeps a payload queued while a drain is between its read and its write', async () => {
        const {useCube} = await import('@/composables/useCube');
        const cube = useCube();
        await saveQueue([item(801)]);

        disk.parkNextQueueWrite = true;
        const drain = cube.drainQueue();
        await vi.waitFor(() => expect(disk.parked).not.toBeNull());
        const queued = enqueuePayload(item(900));
        await new Promise((resolve) => setTimeout(resolve, 0));
        disk.parked?.();
        await Promise.all([drain, queued]);

        expect(api.postIngest).toHaveBeenCalledTimes(1);
        expect(await loadQueue()).toEqual([item(900)]);
    });
});
