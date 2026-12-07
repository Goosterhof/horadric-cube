import type {AspectCatalogEntry, DiabloClass, ParsedTooltip} from '@/types/cube';

import {buildIngestPayload, fetchAspectCatalog, postIngest, ReliquaryError, resolveAspectId} from '@/services/api';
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
    const payload = buildIngestPayload(parsed(text), await catalog(), classSetting);
    if (!payload) throw new Error('nothing to send');
    fetchMock.mockResolvedValueOnce(Response.json({status: 'created', id: 1}));
    await postIngest(BACKEND, payload);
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

    it('builds nothing when neither the tooltip nor the setting names a class', () => {
        expect(buildIngestPayload(parsed(CLASSLESS_ITEM_TEXT), [], null)).toBeNull();
        expect(buildIngestPayload(parsed(CLASSLESS_ASPECT_TEXT), [], null)).toBeNull();
    });
});
