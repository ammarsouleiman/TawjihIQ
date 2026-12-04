// Shared input validation for user-entered data.

// A person's name: letters from any alphabet (Latin, Arabic, French accents…)
// and their combining marks, as words separated by a single space, hyphen,
// apostrophe or dot. Digits, brackets and other symbols are rejected,
// e.g. "Ali (Student)" or "Lara_99".
const NAME_RE = /^[\p{L}\p{M}]+(?:(?:[ \-'’]|\.\s?)[\p{L}\p{M}]+)*\.?$/u;

/** Collapse repeated whitespace and trim. */
export function normalizeName(value: unknown): string {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

/** Returns an error message, or null when the name is valid. */
export function personNameError(value: unknown): string | null {
  const name = normalizeName(value);
  if (!name) return "Name is required.";
  const letters = name.match(/\p{L}/gu)?.length ?? 0;
  if (letters < 2) return "Name must contain at least 2 letters.";
  if (name.length > 60) return "Name must be 60 characters or fewer.";
  if (!NAME_RE.test(name)) return "Name can only contain letters, spaces, hyphens and apostrophes.";
  return null;
}
