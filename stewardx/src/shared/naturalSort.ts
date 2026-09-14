// Case-insensitive, numeric-aware, width-insensitive — not diacritic-insensitive (R32). One
// shared collator: constructing one per comparison is slow, and the command palette and the file
// tree are meant to order the same filenames the same way.
export const NATURAL_SORT = new Intl.Collator(undefined, { numeric: true, sensitivity: 'accent' })
