const ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyz';

/** A 7-char base36 id from the platform crypto source, for `data-slide` and `data-el`. */
export function newId(): string {
  const bytes = new Uint8Array(7);
  crypto.getRandomValues(bytes);
  let id = '';
  // 252 = 7 * 36: dropping bytes >= 252 keeps every character equally likely.
  for (let i = 0; i < bytes.length; i++) {
    let b = bytes[i];
    while (b >= 252) b = crypto.getRandomValues(new Uint8Array(1))[0];
    id += ALPHABET[b % 36];
  }
  return id;
}

/** A new id that `taken` does not contain yet. The id is added to `taken`. */
export function uniqueId(taken: Set<string>): string {
  let id = newId();
  while (taken.has(id)) id = newId();
  taken.add(id);
  return id;
}
