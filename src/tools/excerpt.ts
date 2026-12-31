const ASKED_LENGTH = 120;

/**
 * The part of a passage in which the words of the query stand, about `length` characters of it,
 * in one line. `words` are those words with their weights (see searchChunks). When that part is
 * in an answer, it starts with what the user had asked. "…" stands where something is left out.
 */
export function excerpt(content: string, words: Map<string, number>, length: number): string {
  // Blanks first, so that indented code does not use up the length. Turns are told apart by blank lines.
  const text = content.normalize("NFC").trim().replace(/\s+/g, (blank) => (/\n\s*\n/.test(blank) ? "\n\n" : " "));
  if (text.length <= length) return oneLine(text);

  const { plain, place } = plainForm(text);
  const part = bestPart(plain, new Map([...words].map(([word, weight]) => [plainForm(word).plain, weight])), length);
  part.start = place(part.start);
  part.hit = place(part.hit);
  const start = characterStart(text, part.start);
  const end = characterStart(text, part.start + length);
  const shown = (start > 0 ? "…" : "") + oneLine(text.slice(start, end)) + (end < text.length ? "…" : "");
  const asked = start > 0 ? question(text, start, part.hit) : "";
  if (!asked) return shown;
  const cut = characterStart(asked, ASKED_LENGTH);
  return `User: ${cut < asked.length ? asked.slice(0, cut).trimEnd() + "…" : asked} → ${shown}`;
}

const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();

/** `at`, or the place before it where the character that it would cut in two begins (an emoji, a letter with its marks). */
function characterStart(text: string, at: number): number {
  if (at >= text.length) return text.length;
  while (at > 0 && /[\udc00-\udfff\p{M}]/u.test(text[at])) at--;
  return at;
}

/**
 * The text in a form in which a word is the same however it is written, as in the index: in lower
 * case, without accents (réunion) and special forms of letters (ＡＰＩ), chunk_index as chunk-index.
 * `place` tells where in the text a place of that form is: some letters change their length.
 */
function plainForm(text: string): { plain: string; place: (at: number) => number } {
  const moved: { from: number; by: number }[] = [{ from: 0, by: 0 }];
  const plain = text
    .replace(/[^\x00-\x7f\uac00-\ud7a3][\uff9e\uff9f]?/gu, (letter, at: number) => {
      const form = letter.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").normalize("NFKC").toLowerCase();
      const { by } = moved[moved.length - 1];
      if (form.length !== letter.length) moved.push({ from: at - by + form.length, by: by + letter.length - form.length });
      return form;
    })
    .replace(/[A-Z_]+/g, (letters) => letters.toLowerCase().replaceAll("_", "-"));
  const place = (at: number) => {
    let i = moved.length - 1;
    while (moved[i].from > at) i--;
    return at + moved[i].by;
  };
  return { plain, place };
}

/** Where the words stand closest together, the rare ones first of all; the start of the text when there are none. */
function bestPart(text: string, words: Map<string, number>, length: number): { start: number; hit: number } {
  const hits: { at: number; word: string }[] = [];
  for (const word of words.keys()) {
    for (let at = text.indexOf(word); at !== -1; at = text.indexOf(word, at + word.length)) {
      // "cli" is found in "client", as in the index, but not in "decline"
      if (at === 0 || !/[a-z0-9]/.test(word[0]) || !/[a-z0-9]/.test(text[at - 1])) hits.push({ at, word });
    }
  }
  hits.sort((a, b) => a.at - b.at);

  // A part begins a little before one of the hits. `inside` counts the words of the present one.
  const inside = new Map<string, number>();
  let best = { start: 0, hit: 0, weight: 0 };
  let first = 0;
  let next = 0;
  const last = Math.max(0, text.length - length);
  for (const { at } of hits) {
    const start = Math.min(Math.max(0, at - Math.floor(length / 4)), last);
    for (; next < hits.length && (start === last || hits[next].at < start + length * 0.8); next++) {
      inside.set(hits[next].word, (inside.get(hits[next].word) ?? 0) + 1);
    }
    for (; hits[first].at < start; first++) {
      const left = inside.get(hits[first].word)! - 1;
      if (left > 0) inside.set(hits[first].word, left);
      else inside.delete(hits[first].word);
    }
    let weight = 0;
    for (const word of words.keys()) if (inside.has(word)) weight += words.get(word)!;
    if (weight > best.weight) best = { start, hit: hits[first].at, weight };
  }
  return best;
}

/** What the user had asked before `hit`, unless it is in the excerpt that starts at `start`. */
function question(text: string, start: number, hit: number): string {
  const before = `\n\n${text.slice(0, hit)}`;
  const from = before.lastIndexOf("\n\nUser: ");
  const to = before.indexOf("\n\nAssistant: ", from);
  return from === -1 || to === -1 || from >= start ? "" : oneLine(before.slice(from + "\n\nUser: ".length, to));
}
