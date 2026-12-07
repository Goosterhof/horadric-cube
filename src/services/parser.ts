// OCR text → ParsedTooltip.
//
// This is the v0 parser. It handles the obvious shapes of D4 item and aspect
// tooltips and reads what the backend's ingest payload is built from
// (buildIngestPayload in services/api.ts). The investor will iterate against
// real captures — every miss surfaces a heuristic to add. The structure here is
// deliberately simple so that iteration costs nothing.

import type {DiabloClass, ItemAffix, ItemRarity, ItemSlot, ParsedAspect, ParsedItem, ParsedTooltip} from '@/types/cube';

const CLASS_KEYWORDS: Record<DiabloClass, string[]> = {
    barbarian: ['barbarian'],
    druid: ['druid'],
    necromancer: ['necromancer'],
    paladin: ['paladin'],
    rogue: ['rogue'],
    sorcerer: ['sorcerer', 'sorceress'],
    spiritborn: ['spiritborn'],
    warlock: ['warlock'],
};

const SLOT_KEYWORDS: Array<[ItemSlot, string[]]> = [
    ['helm', ['helm', 'helmet']],
    ['chest', ['chest armor', 'chest']],
    ['gloves', ['gloves']],
    ['boots', ['boots']],
    ['pants', ['pants']],
    ['amulet', ['amulet']],
    ['ring', ['ring']],
    ['two-handed', ['two-handed']],
    ['ranged', ['ranged']],
    ['offhand', ['off-hand', 'offhand', 'shield', 'focus', 'totem']],
    ['weapon', ['sword', 'axe', 'mace', 'polearm', 'bow', 'crossbow', 'wand', 'staff', 'weapon']],
];

const RARITY_KEYWORDS: Array<[ItemRarity, string[]]> = [
    ['mythic', ['mythic']],
    ['unique', ['unique']],
    ['legendary', ['legendary']],
    ['rare', ['rare']],
    ['magic', ['magic']],
    ['common', ['common', 'normal']],
];

export function parseTooltip(rawText: string): ParsedTooltip | null {
    const cleaned = normalize(rawText);
    if (cleaned.length === 0) return null;

    if (looksLikeAspect(cleaned)) {
        return parseAspect(cleaned);
    }
    if (looksLikeItem(cleaned)) {
        return parseItem(cleaned);
    }
    return null;
}

function normalize(text: string): string {
    // Collapse runs of whitespace and strip control characters; OCR output is
    // noisy and tooltip lines often arrive with stray glyphs at the margins.
    return text
        .replace(/\0/g, '')
        .replace(/[ \t]+/g, ' ')
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
        .join('\n');
}

function looksLikeAspect(text: string): boolean {
    return /aspect of /i.test(text) || /codex power/i.test(text) || /'s aspect/i.test(text);
}

function looksLikeItem(text: string): boolean {
    return /item power/i.test(text) || /\+\d+(\.\d+)?%/.test(text) || /\bdamage\b/i.test(text);
}

function parseItem(text: string): ParsedItem {
    const lines = text.split('\n');
    const rarity = detect(text, RARITY_KEYWORDS);
    const slot = detect(text, SLOT_KEYWORDS);
    const cls = detectClass(text);
    const itemPower = matchNumber(text, /item power[:\s]+(\d{2,4})/i);
    const name = lines[0] && !/item power/i.test(lines[0]) ? lines[0] : undefined;
    const affixes = extractAffixes(lines);

    return {type: 'item', rarity, slot, class: cls, itemPower: itemPower ?? undefined, name, affixes};
}

function parseAspect(text: string): ParsedAspect {
    const lines = text.split('\n');
    const nameLine = lines.find((l) => /aspect of /i.test(l)) ?? lines[0];
    const trimmedName = nameLine.replace(/^[^\w]+/, '').trim();
    const aspectName = trimmedName === '' ? 'Unknown Aspect' : trimmedName;
    const cls = detectClass(text);
    const slot = detect(text, SLOT_KEYWORDS);
    const imprintRoll = matchNumber(text, /([+-]?\d+(?:\.\d+)?)/);
    const description = lines
        .filter((l) => !/aspect of /i.test(l) && !/codex power/i.test(l))
        .join(' ')
        .trim();

    return {
        type: 'aspect',
        aspectName,
        class: cls,
        slot,
        imprintRoll: imprintRoll ?? undefined,
        description: description.length > 0 ? description : undefined,
    };
}

function detect<T extends string>(text: string, table: Array<[T, string[]]>): T | undefined {
    const lower = text.toLowerCase();
    for (const [key, keywords] of table) {
        if (keywords.some((k) => lower.includes(k))) return key;
    }
    return undefined;
}

function detectClass(text: string): DiabloClass | undefined {
    const lower = text.toLowerCase();
    for (const [cls, keywords] of Object.entries(CLASS_KEYWORDS) as Array<[DiabloClass, string[]]>) {
        if (keywords.some((k) => lower.includes(k))) return cls;
    }
    return undefined;
}

function matchNumber(text: string, pattern: RegExp): number | null {
    const m = text.match(pattern);
    if (!m?.[1]) return null;
    const n = Number.parseFloat(m[1]);
    return Number.isFinite(n) ? n : null;
}

function extractAffixes(lines: string[]): ItemAffix[] {
    const affixes: ItemAffix[] = [];
    for (const line of lines) {
        // Affix shapes seen in D4 tooltips:
        //   "+15.5% Critical Strike Damage"
        //   "+450 Maximum Life"
        //   "5.5% Lucky Hit Chance"
        const match = line.match(/^([+-]?\d+(?:\.\d+)?)%?\s+(.+)$/);
        if (match?.[1] && match[2]) {
            affixes.push({value: Number.parseFloat(match[1]), name: match[2].trim()});
        }
    }
    return affixes;
}
