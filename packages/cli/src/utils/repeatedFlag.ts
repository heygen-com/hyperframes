/** Every value of a flag given more than once (citty keeps only the last). */
export function repeated(raw: string[], flag: string): string[] {
  return raw.flatMap((a, i) =>
    a === flag && raw[i + 1] !== undefined
      ? [raw[i + 1]!]
      : a.startsWith(`${flag}=`)
        ? [a.slice(flag.length + 1)]
        : [],
  );
}
