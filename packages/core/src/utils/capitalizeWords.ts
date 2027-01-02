const UNICODE_WORD_START_LETTER = /(?<![\p{L}\p{M}\p{N}])\p{L}/gu;

export function capitalizeWords(text: string): string {
  return text.replace(UNICODE_WORD_START_LETTER, (char) => char.toUpperCase());
}
