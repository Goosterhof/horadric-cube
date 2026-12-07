import {parseTooltip} from '@/services/parser';
import {describe, expect, it} from 'vitest';

function itemNaming(cls: string): string {
    return ['Ashen Wanderer Helm', 'Legendary Helm', cls, 'Item Power: 800', '+6.0% Critical Strike Chance'].join('\n');
}

describe('parseTooltip', () => {
    it('reads each affix value as a number, without its percent sign', () => {
        const parsed = parseTooltip(`${itemNaming('Necromancer')}\n+450 Maximum Life`);

        expect(parsed?.type === 'item' && parsed.affixes).toEqual([
            {value: 6, name: 'Critical Strike Chance'},
            {value: 450, name: 'Maximum Life'},
        ]);
    });

    it.each([
        ['Paladin', 'paladin'],
        ['Warlock', 'warlock'],
    ])('reads the %s class from a tooltip', (named, cls) => {
        expect(parseTooltip(itemNaming(named))?.class).toBe(cls);
    });
});
