/** Digits, with commas only between groups of three ("1,234,567"), and at most one decimal point. */
const NUMBER = String.raw`(?:(?:\d+|[1-9]\d{0,2}(?:,\d{3})+)(?:\.\d*)?|\.\d+)`;
const PATTERN = {
  dollars: new RegExp(String.raw`^(-?)\s*\$?\s*(${NUMBER})$`),
  percent: new RegExp(String.raw`^(-?)\s*(${NUMBER})\s*%?$`),
};

/**
 * Reads a typed amount as hundredths: cents for dollars, basis points for percentages. Null when
 * blank, NaN when it isn't a plain amount in that unit: "2%" in a dollar field, "$5" in a percent
 * field, "1e5", "0x10", "12,50" or "12 50". Every money and percent field uses this, so they all
 * refuse the same text. Callers check the sign and the limits.
 */
export function parseHundredths(unit: 'dollars' | 'percent', text: string): number | null {
  const t = text.trim();
  if (!t) return null;
  const match = PATTERN[unit].exec(t);
  if (!match) return Number.NaN;
  const value = Math.round(Number(match[2]!.replace(/,/g, '')) * 100);
  return match[1] && value ? -value : value;
}
