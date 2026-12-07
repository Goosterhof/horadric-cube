// Talking to The Horadrim's reliquary gate.
//
// Fetch through Tauri's HTTP plugin so the request is visible to the
// allowlisted host scope and not subject to webview CORS. Two endpoints:
//   - GET /api/catalog/aspects → static catalog mirror (used to map OCR'd
//     aspect names to aspect_ids before submission).
//   - POST /api/ingest/tooltip → the gate that consumes parsed payloads.

import type {AspectCatalogEntry, DiabloClass, IngestPayload, IngestResult, ParsedTooltip} from '@/types/cube';

import {getToken} from '@/services/auth';
import {fetch as tauriFetch} from '@tauri-apps/plugin-http';

export class ReliquaryError extends Error {
    constructor(
        message: string,
        public readonly status?: number,
        public readonly body?: unknown,
    ) {
        super(message);
        this.name = 'ReliquaryError';
    }
}

export async function fetchAspectCatalog(backendUrl: string): Promise<AspectCatalogEntry[]> {
    const url = new URL('/api/catalog/aspects', backendUrl);
    const response = await tauriFetch(url.toString(), {method: 'GET', headers: {Accept: 'application/json'}});
    if (!response.ok) {
        throw new ReliquaryError(`catalog fetch refused (${response.status})`, response.status);
    }
    const body: unknown = await response.json();
    const entries: unknown = Array.isArray(body) ? body : (body as {data?: unknown} | null)?.data;
    if (!Array.isArray(entries) || !entries.every(isCatalogEntry)) {
        throw new ReliquaryError('catalog answer has an unexpected shape', response.status);
    }
    return entries;
}

function isCatalogEntry(entry: unknown): entry is AspectCatalogEntry {
    const e = entry as Partial<Record<keyof AspectCatalogEntry, unknown>> | null;
    return typeof e?.aspect_id === 'string' && typeof e.name === 'string';
}

export async function postIngest(backendUrl: string, payload: IngestPayload): Promise<IngestResult> {
    const token = await getToken();
    if (!token) {
        throw new ReliquaryError('no bearer token — authenticate via Settings');
    }
    const url = new URL('/api/ingest/tooltip', backendUrl);
    const response = await tauriFetch(url.toString(), {
        method: 'POST',
        headers: {Accept: 'application/json', 'Content-Type': 'application/json', Authorization: `Bearer ${token}`},
        body: JSON.stringify(payload),
    });

    if (response.status === 401) {
        throw new ReliquaryError('the bearer was rejected — re-authenticate', 401);
    }
    if (!response.ok) {
        const body: unknown = await response.json().catch(() => null);
        const reason = (body as {message?: unknown} | null)?.message;
        const said = typeof reason === 'string' ? `: ${reason}` : '';
        throw new ReliquaryError(`ingest failed (${response.status})${said}`, response.status, body);
    }
    return (await response.json()) as IngestResult;
}

export type FailureKind = 'auth' | 'refused' | 'misdirected' | 'retry';

// The backend refuses a payload it can never take with a 400 or a 422. A 403,
// 404 or 405 is about where the request went, not about the payload. Any other
// failure, a status not known here included, may pass on a retry.
export function failureKind(err: unknown): FailureKind {
    const status = err instanceof ReliquaryError ? err.status : undefined;
    if (status === 401) return 'auth';
    if (status === 400 || status === 422) return 'refused';
    if (status === 403 || status === 404 || status === 405) return 'misdirected';
    return 'retry';
}

/**
 * Resolves an OCR-extracted aspect name to an aspect_id from the cached
 * catalog. Returns null when no confident match is found, and the aspect is
 * then not sent.
 */
export function resolveAspectId(catalog: AspectCatalogEntry[], rawName: string): string | null {
    const needle = rawName.trim().toLowerCase();
    if (!needle) return null;

    // Exact match wins; otherwise look for a substring match in either direction.
    const exact = catalog.find((entry) => entry.name.toLowerCase() === needle);
    if (exact) return exact.aspect_id;

    const partial = catalog.find((entry) => {
        const haystack = entry.name.toLowerCase();
        return haystack.includes(needle) || needle.includes(haystack);
    });
    return partial?.aspect_id ?? null;
}

export type BuiltPayload = {payload: IngestPayload} | {unsent: string};

export function buildIngestPayload(
    parsed: ParsedTooltip,
    catalog: AspectCatalogEntry[],
    classSetting: DiabloClass | null,
): BuiltPayload {
    const cls = parsed.class ?? classSetting;
    if (!cls) return {unsent: 'this tooltip names no class — pick your class in Settings, then capture again'};

    let payload: IngestPayload;
    if (parsed.type === 'item') {
        payload = {type: 'item', class: cls, slot: parsed.slot, item_power: parsed.itemPower, affixes: parsed.affixes};
    } else {
        if (catalog.length === 0) {
            return {unsent: "not sent: the aspect catalog isn't loaded yet — sync it in Settings, then capture again"};
        }
        const aspectId = resolveAspectId(catalog, parsed.aspectName);
        if (!aspectId) return {unsent: `not sent: "${parsed.aspectName}" isn't in the aspect catalog`};
        payload = {
            type: 'aspect',
            class: cls,
            slot: parsed.slot,
            imprint: {aspect_id: aspectId, roll: parsed.imprintRoll},
        };
    }
    const missing = unsendable(payload, catalog);
    return missing.length > 0 ? {unsent: `not sent: ${missing.join(', ')}`} : {payload};
}

interface StoredPayload {
    type?: unknown;
    class?: unknown;
    slot?: unknown;
    item_power?: unknown;
    affixes?: unknown;
    imprint?: {aspect_id?: unknown; roll?: unknown} | null;
}

/**
 * Lists why the backend's ingest rules would refuse this payload. A payload
 * from the queue is read as stored, since an older Cube queued another shape.
 * With no catalog loaded, an aspect_id can't be checked and isn't held against
 * the payload. Empty means it can be sent.
 */
export function unsendable(payload: IngestPayload, catalog: AspectCatalogEntry[]): string[] {
    const p = payload as StoredPayload;
    const missing: string[] = [];
    if (!isFilled(p.class)) missing.push('no class');
    if (!isFilled(p.slot)) missing.push('no slot');
    return [...missing, ...(p.type === 'item' ? itemProblems(p) : aspectProblems(p, catalog))];
}

function isFilled(value: unknown): boolean {
    return typeof value === 'string' && value !== '';
}

function itemProblems(p: StoredPayload): string[] {
    const missing: string[] = [];
    const power = p.item_power;
    if (typeof power !== 'number' || !Number.isInteger(power) || power < 1 || power > 5000) {
        missing.push('no item_power between 1 and 5000');
    }
    if (!Array.isArray(p.affixes) || p.affixes.length === 0 || !p.affixes.every(isAffix)) {
        missing.push('no affixes with a numeric value');
    }
    return missing;
}

function aspectProblems(p: StoredPayload, catalog: AspectCatalogEntry[]): string[] {
    const missing: string[] = [];
    const id = p.imprint?.aspect_id;
    if (typeof id !== 'string') missing.push('no aspect_id');
    else if (catalog.length > 0 && !catalog.some((entry) => entry.aspect_id === id)) {
        missing.push(`aspect ${id} isn't in the aspect catalog`);
    }
    if (typeof p.imprint?.roll !== 'number') missing.push('no roll');
    return missing;
}

function isAffix(affix: unknown): boolean {
    const a = affix as {name?: unknown; value?: unknown} | null;
    return typeof a?.name === 'string' && typeof a.value === 'number' && Number.isFinite(a.value);
}
