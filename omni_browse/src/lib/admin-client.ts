// Browser side of the admin key (audit SEC-4): where it lives and how it is sent.
//
// Before: localStorage, and `?key=` appended to every admin API URL, which put it in the proxy's access log and in
// browser history. Now: sessionStorage (gone when the tab closes), sent only in the X-Admin-Key header, and a `?key=`
// on the page address is taken once and removed from the address bar.

const STORAGE_KEY = 'cp_admin_key';

/** The stored key, or ''. Also: takes a one-time `?key=` from the page URL, and moves an old localStorage key here. */
export function loadAdminKey(): string {
  try {
    const url = new URL(window.location.href);
    const fromUrl = url.searchParams.get('key');
    if (fromUrl) {
      sessionStorage.setItem(STORAGE_KEY, fromUrl.trim());
      url.searchParams.delete('key');
      window.history.replaceState(null, '', url.pathname + (url.search || '') + url.hash);
    }
    const legacy = localStorage.getItem(STORAGE_KEY);
    if (legacy) {
      if (!sessionStorage.getItem(STORAGE_KEY)) sessionStorage.setItem(STORAGE_KEY, legacy);
      localStorage.removeItem(STORAGE_KEY);
    }
    return sessionStorage.getItem(STORAGE_KEY) ?? '';
  } catch {
    return '';
  }
}

export function saveAdminKey(key: string): void {
  try {
    sessionStorage.setItem(STORAGE_KEY, key);
  } catch {
    // storage blocked: the key still works for this page view
  }
}

/** Headers for an admin API call. Merge with Content-Type for a JSON body. */
export function adminHeaders(key: string, extra: Record<string, string> = {}): Record<string, string> {
  return { 'x-admin-key': key, ...extra };
}
