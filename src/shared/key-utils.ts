/**
 * Guard against accidental Enter submission during CJK / IME composition.
 * Ported 1:1 from Pinako key-utils.js.
 */
export function isRealEnter(e: { key?: string; isComposing?: boolean; keyCode?: number } | null | undefined): boolean {
  return Boolean(e && e.key === "Enter" && !e.isComposing && e.keyCode !== 229);
}
