import type {AspectCatalogEntry, DiabloClass, IngestPayload, ParsedTooltip} from '@/types/cube';

import {
    buildIngestPayload,
    failureKind,
    fetchAspectCatalog,
    postIngest,
    ReliquaryError,
    resolveAspectId,
    unsendable,
} from '@/services/api';
import {parseTooltip} from '@/services/parser';
import {fetch as tauriFetch} from '@tauri-apps/plugin-http';
import {beforeEach, describe, expect, it, vi} from 'vitest';

import catalogAnswer from './catalog.fixture.json';

vi.mock('@tauri-apps/plugin-http', () => ({fetch: vi.fn<typeof tauriFetch>()}));
vi.mock('@/services/auth', () => ({getToken: vi.fn<() => Promise<string | null>>(() => Promise.resolve('a-bearer'))}));

const fetchMock = vi.mocked(tauriFetch);
const BACKEND = 'http://127.0.0.1:8000';

const ASPECT_TEXT = [
    'Aspect of the Cinder Tithe',
    'Legendary Aspect',
    'Barbarian',
    'Codex Power',
    'Each kill banks a Cinder; at 40 Cinders your next Skill deals 15% more Fire damage.',
    'Can be imprinted on Gloves',
].join('\n');
const ITEM_TEXT = [
    'Ashen Wanderer Helm',
    'Legendary Helm',
    'Necromancer',
    'Item Power: 800',
    '+6.0% Critical Strike Chance',
    '+450 Maximum Life',
].join('\n');
const CLASSLESS_ITEM_TEXT = ITEM_TEXT.replace('Necromancer\n', '');
const CLASSLESS_ASPECT_TEXT = ASPECT_TEXT.replace('Barbarian\n', '');

function parsed(text: string): ParsedTooltip {
    const result = parseTooltip(text);
    if (!result) throw new Error('the fixture did not parse');
    return result;
}

async function catalog(): Promise<AspectCatalogEntry[]> {
    fetchMock.mockResolvedValueOnce(Response.json(catalogAnswer));
    return fetchAspectCatalog(BACKEND);
}

async function sentBody(text: string, classSetting: DiabloClass | null = null): Promise<unknown> {
    const built = buildIngestPayload(parsed(text), await catalog(), classSetting);
    if ('unsent' in built) throw new Error(built.unsent);
    fetchMock.mockResolvedValueOnce(Response.json({status: 'created', id: 1}));
    await postIngest(BACKEND, built.payload);
    const body = fetchMock.mock.lastCall?.[1]?.body;
    if (typeof body !== 'string') throw new Error('the payload was not sent as a JSON string');
    return JSON.parse(body);
}

beforeEach(() => {
    fetchMock.mockReset();
});

describe('the catalog', () => {
    it('resolves an aspect name to its aspect_id from the snake_case answer', async () => {
        expect(resolveAspectId(await catalog(), 'Aspect of the Cinder Tithe')).toBe('Legendary_Barb_901');
    });

    it('refuses an answer whose entries carry no aspect_id', async () => {
        const camel = catalogAnswer.data.map(({aspect_id, ...rest}) => ({...rest, aspectId: aspect_id}));
        fetchMock.mockResolvedValueOnce(Response.json({data: camel, count: camel.length}));

        await expect(fetchAspectCatalog(BACKEND)).rejects.toBeInstanceOf(ReliquaryError);
    });
});

describe('the ingest payload', () => {
    it('sends an aspect with its class and an imprint of the catalog-resolved id and roll', async () => {
        expect(await sentBody(ASPECT_TEXT)).toEqual({
            type: 'aspect',
            class: 'barbarian',
            slot: 'gloves',
            imprint: {aspect_id: 'Legendary_Barb_901', roll: 40},
        });
    });

    it('sends an item with its item_power, class and numeric affix values', async () => {
        expect(await sentBody(ITEM_TEXT)).toEqual({
            type: 'item',
            class: 'necromancer',
            slot: 'helm',
            item_power: 800,
            affixes: [
                {value: 6, name: 'Critical Strike Chance'},
                {value: 450, name: 'Maximum Life'},
            ],
        });
    });

    it('takes the class setting when the tooltip names no class', async () => {
        expect(await sentBody(CLASSLESS_ITEM_TEXT, 'paladin')).toMatchObject({class: 'paladin'});
        expect(await sentBody(CLASSLESS_ASPECT_TEXT, 'warlock')).toMatchObject({class: 'warlock'});
    });

    it("keeps the tooltip's class over the class setting", async () => {
        expect(await sentBody(ITEM_TEXT, 'paladin')).toMatchObject({class: 'necromancer'});
    });

    it('builds nothing when neither the tooltip nor the setting names a class', async () => {
        const unsent = {unsent: expect.stringMatching(/names no class/) as string};
        expect(buildIngestPayload(parsed(CLASSLESS_ITEM_TEXT), await catalog(), null)).toEqual(unsent);
        expect(buildIngestPayload(parsed(CLASSLESS_ASPECT_TEXT), await catalog(), null)).toEqual(unsent);
    });
});

describe('a capture the backend would refuse', () => {
    it('is not built, and names what the item lacks', async () => {
        const text = ['Ashen Trinket', 'Necromancer', '+6.0% Critical Strike Chance'].join('\n');

        expect(buildIngestPayload(parsed(text), await catalog(), null)).toEqual({
            unsent: 'not sent: no slot, no item_power between 1 and 5000',
        });
    });

    it('is not built when the aspect gives no roll', async () => {
        const text = ['Aspect of the Cinder Tithe', 'Barbarian', 'Codex Power', 'Can be imprinted on Gloves'].join(
            '\n',
        );

        expect(buildIngestPayload(parsed(text), await catalog(), null)).toEqual({unsent: 'not sent: no roll'});
    });

    it('is not built when the aspect is not in the catalog', async () => {
        const text = ASPECT_TEXT.replace('Aspect of the Cinder Tithe', 'Aspect of Nowhere Known');

        expect(buildIngestPayload(parsed(text), await catalog(), null)).toEqual({
            unsent: 'not sent: "Aspect of Nowhere Known" isn\'t in the aspect catalog',
        });
    });

    it('is not built, and says the catalog is not loaded, when there is no catalog', () => {
        expect(buildIngestPayload(parsed(ASPECT_TEXT), [], null)).toEqual({
            unsent: "not sent: the aspect catalog isn't loaded yet — sync it in Settings, then capture again",
        });
    });
});

describe('a queued payload', () => {
    const oldItem = {
        type: 'item',
        class: 'necromancer',
        slot: 'helm',
        itemPower: 800,
        affixes: [{value: '+6.0%', name: 'Critical Strike Chance'}],
    };
    const oldAspect = {
        type: 'aspect',
        aspectName: 'Aspect of the Cinder Tithe',
        classRestriction: 'barbarian',
        slot: 'gloves',
        imprintRoll: 40,
    };
    const queuedAspect: IngestPayload = {
        type: 'aspect',
        class: 'barbarian',
        slot: 'gloves',
        imprint: {aspect_id: 'Legendary_Barb_903', roll: 40},
    };

    it("in an older Cube's shape is named unsendable", async () => {
        expect(unsendable(oldItem as unknown as IngestPayload, await catalog())).toEqual([
            'no item_power between 1 and 5000',
            'no affixes with a numeric value',
        ]);
        expect(unsendable(oldAspect as unknown as IngestPayload, await catalog())).toEqual([
            'no class',
            'no aspect_id',
            'no roll',
        ]);
    });

    it.each([0, 5001, 800.5])('with an item_power of %s is unsendable', async (power) => {
        const queued: IngestPayload = {
            type: 'item',
            class: 'druid',
            slot: 'boots',
            item_power: power,
            affixes: [{name: 'Maximum Life', value: 450}],
        };

        expect(unsendable(queued, await catalog())).toEqual(['no item_power between 1 and 5000']);
    });

    it('naming an aspect the catalog no longer holds is unsendable', async () => {
        expect(unsendable(queuedAspect, await catalog())).toEqual([
            "aspect Legendary_Barb_903 isn't in the aspect catalog",
        ]);
    });

    it('naming an aspect is not held against the catalog when none is loaded', () => {
        expect(unsendable(queuedAspect, [])).toEqual([]);
    });
});

describe('a failed ingest', () => {
    it("carries the backend's reason", async () => {
        fetchMock.mockResolvedValueOnce(Response.json({message: 'The class field is required.'}, {status: 422}));
        const payload: IngestPayload = {type: 'item', class: 'druid', slot: 'helm', item_power: 800, affixes: []};

        await expect(postIngest(BACKEND, payload)).rejects.toThrow('ingest failed (422): The class field is required.');
    });

    it.each([400, 422])('is a refusal of the payload after a %i', (status) => {
        expect(failureKind(new ReliquaryError('refused', status))).toBe('refused');
    });

    it.each([403, 404, 405])('is about where the request went after a %i', (status) => {
        expect(failureKind(new ReliquaryError('refused', status))).toBe('misdirected');
    });

    it('is about the bearer after a 401', () => {
        expect(failureKind(new ReliquaryError('unauthenticated', 401))).toBe('auth');
    });

    it.each([408, 409, 413, 418, 429, 500, 502, 503])('is retried after a %i', (status) => {
        expect(failureKind(new ReliquaryError('failed', status))).toBe('retry');
    });

    it('is retried after a network failure', () => {
        expect(failureKind(new TypeError('fetch failed'))).toBe('retry');
    });
});
