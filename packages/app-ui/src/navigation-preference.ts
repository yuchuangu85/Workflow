/** Renderer-only navigation preference; absent or invalid values use icon-only navigation. */
export const MENU_LABELS_STORAGE_KEY = "mx.ui.menuLabels";

export function readMenuLabelsPreference(storage?: Pick<Storage, "getItem">): boolean {
  try {
    return (storage ?? window.localStorage).getItem(MENU_LABELS_STORAGE_KEY) === "true";
  } catch {
    return false;
  }
}

export function saveMenuLabelsPreference(visible: boolean, storage?: Pick<Storage, "setItem">): void {
  try {
    (storage ?? window.localStorage).setItem(MENU_LABELS_STORAGE_KEY, String(visible));
  } catch {
    // Storage may be unavailable; keep the in-memory preference for this session.
  }
}
