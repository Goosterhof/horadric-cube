import type {CubeSettings, IngestPayload} from '@/types/cube';

import * as api from '@/services/api';
import {captureAndOcr} from '@/services/cube';
import {enqueuePayload} from '@/services/storage';
import {DEFAULT_SETTINGS} from '@/types/cube';
import {beforeEach, describe, expect, it, vi} from 'vitest';

vi.mock('@/services/api', async (importOriginal) => ({
    ...(await importOriginal<typeof api>()),
    postIngest: vi.fn<typeof api.postIngest>(() => Promise.resolve({status: 'created', id: 1})),
}));
vi.mock('@/services/auth', () => ({}));
vi.mock('@/services/cube', () => ({
    captureAndOcr: vi.fn<typeof captureAndOcr>(),
    setTrayState: vi.fn<() => Promise<void>>(() => Promise.resolve()),
    rebindHotkey: vi.fn<() => Promise<void>>(() => Promise.resolve()),
    currentHotkey: vi.fn<() => Promise<string | null>>(() => Promise.resolve('Ctrl+Shift+H')),
}));
vi.mock('@/services/storage', () => ({
    enqueuePayload: vi.fn<typeof enqueuePayload>(() => Promise.resolve()),
    loadQueue: vi.fn<() => Promise<IngestPayload[]>>(() => Promise.resolve([])),
    saveQueue: vi.fn<() => Promise<void>>(() => Promise.resolve()),
    saveSettings: vi.fn<() => Promise<void>>(() => Promise.resolve()),
}));

const CLASSLESS_ITEM_TEXT = [
    'Ashen Wanderer Helm',
    'Legendary Helm',
    'Item Power: 800',
    '+6.0% Critical Strike Chance',
].join('\n');

async function captureWith(settings: Partial<CubeSettings>) {
    vi.resetModules();
    const {useCube} = await import('@/composables/useCube');
    const cube = useCube();
    await cube.updateSettings({...DEFAULT_SETTINGS, backendUrl: 'http://127.0.0.1:8000', ...settings});
    vi.mocked(captureAndOcr).mockResolvedValueOnce({rawText: CLASSLESS_ITEM_TEXT, elapsedMs: 1, pngPath: ''});
    await cube.runCapture();
    return cube;
}

beforeEach(() => {
    vi.clearAllMocks();
});

describe('a capture whose tooltip names no class', () => {
    it('is neither sent nor queued without a class setting, and asks for the class', async () => {
        const cube = await captureWith({diabloClass: null});

        expect(api.postIngest).not.toHaveBeenCalled();
        expect(enqueuePayload).not.toHaveBeenCalled();
        expect(cube.captureLog.value[0]?.error).toMatch(/pick your class in Settings/);
        expect(cube.lastError.value).toMatch(/pick your class in Settings/);
    });

    it('is sent with the class setting', async () => {
        await captureWith({diabloClass: 'paladin'});

        expect(api.postIngest).toHaveBeenCalledWith(
            'http://127.0.0.1:8000',
            expect.objectContaining({class: 'paladin'}),
        );
    });
});
