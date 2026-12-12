/** Last part of a challenge link as a slug: ".../challenge/ipi-wave-4?x" → "ipi-wave-4". */
export function challengeSlugFromUrl(url: string): string {
  let path = '';
  try { path = new URL(url.trim()).pathname; } catch { return ''; }
  const last = path.split('/').filter(Boolean).pop() ?? '';
  let part = last; try { part = decodeURIComponent(last); } catch { /* keep raw */ }
  return part.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
}

/** "ipi-wave-4" → "Ipi wave 4" (a starting name the operator can change). */
export function nameFromSlug(slug: string): string {
  return slug ? slug.replace(/-/g, ' ').replace(/^./, ch => ch.toUpperCase()) : '';
}

/** A free slug for a new challenge, from its link (or name), with -2, -3… when taken. */
export function newChallengeSlug(url: string, name: string, taken: Set<string>): string {
  const base = challengeSlugFromUrl(url) || challengeSlugFromUrl('https://x/' + encodeURIComponent(name)) || 'challenge';
  let slug = base; for (let i = 2; taken.has(slug); i++) slug = `${base}-${i}`;
  return slug;
}
