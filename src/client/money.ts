/** Format millionths of a dollar. Small amounts keep enough digits to be useful. */
export function formatCost(micros: number | null) {
  if (micros === null) return "Cost unknown";
  const dollars = micros / 1_000_000;
  if (dollars === 0) return "$0.00";
  if (dollars < 0.0001) return "<$0.0001";
  return "$" + dollars.toFixed(dollars < 0.01 ? 4 : dollars < 0.1 ? 3 : 2);
}

export const formatTokens = (tokens: number) => tokens >= 1_000_000
  ? `${(tokens / 1_000_000).toFixed(2)}M` : tokens >= 10_000 ? `${(tokens / 1000).toFixed(0)}K` : tokens.toLocaleString();
