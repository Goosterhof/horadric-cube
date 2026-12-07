// Token storage facade.
//
// The actual secret lives in the OS credential store (Windows Credential
// Manager via the keyring crate). This file exists so the rest of the Vue
// layer never imports from @tauri-apps/api/core directly — keeps the boundary
// between TS and Rust visible.

import {invoke} from '@tauri-apps/api/core';

export function getToken(): Promise<string | null> {
    return invoke<string | null>('get_token');
}

export async function storeToken(token: string): Promise<void> {
    await invoke('store_token', {token});
}

export async function clearToken(): Promise<void> {
    await invoke('clear_token');
}
