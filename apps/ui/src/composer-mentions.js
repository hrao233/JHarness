export function findMention(text, position) {
  const end = position ?? text.length;
  const head = text.slice(0, end);
  const match = /(?:^|\s)(@([^\s@]*)|\/([^\s@/\\]*))$/.exec(head);
  if (!match) return null;
  const trigger = match[1][0];
  const tail = text.slice(end).match(trigger === '@' ? /^[^\s@]*/ : /^[^\s@/\\]*/)[0];
  return { trigger, query: match[2] ?? match[3], start: end - match[1].length, end: end + tail.length };
}

const normalized = value => value.normalize('NFKC').toLowerCase();

function subsequence(value, query) {
  let index = 0;
  for (const character of value) {
    if (character === query[index]) index++;
    if (index === query.length) return true;
  }
  return false;
}

export function rankMentions(candidates, query, { limit = 8 } = {}) {
  const cap = items => (Number.isFinite(limit) ? items.slice(0, limit) : items);
  if (!query) return cap(candidates.slice());
  const needle = normalized(query);
  const matches = [];
  for (const candidate of candidates) {
    const name = normalized(candidate.name);
    const terms = (candidate.terms || []).map(normalized);
    let score;
    if (name === needle || terms.includes(needle)) score = 0;
    else if (name.startsWith(needle) || terms.some(term => term.startsWith(needle))) score = 1;
    else if (name.includes(needle) || terms.some(term => term.includes(needle))) score = 2;
    else if ([name, ...terms].some(term => subsequence(term, needle))) score = 3;
    else continue;
    matches.push({ candidate, score });
  }
  return cap(matches.sort((a, b) => a.score - b.score
      || a.candidate.name.length - b.candidate.name.length
      || a.candidate.name.localeCompare(b.candidate.name))
    .map(match => match.candidate));
}
