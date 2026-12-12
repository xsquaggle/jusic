/**
 * The lyrics view's front door for the rest of the app. The overlay and its
 * renderer load on first use, so starting jusic costs nothing extra.
 */

let overlay = null;
const load = () => (overlay ||= import('./overlay.js'));

export async function toggleLyrics() { (await load()).toggleLyrics(); }
export async function openLyrics() { (await load()).openLyrics(); }
export async function closeLyrics() { if (overlay) (await overlay).closeLyrics(); }
export const isLyricsOpen = () => document.body.classList.contains('ly-open');
