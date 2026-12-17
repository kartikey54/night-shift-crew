/** Removes every trailing `char` from `text`. Plain string code, so it runs in linear time. */
export function trimTrailing(text: string, char: string): string {
  let end = text.length;
  while (end > 0 && text[end - 1] === char) end--;
  return text.slice(0, end);
}

/** Removes every leading and trailing `char` from `text`. Plain string code, so it runs in linear time. */
export function trimChar(text: string, char: string): string {
  let start = 0;
  while (start < text.length && text[start] === char) start++;
  return trimTrailing(text.slice(start), char);
}
