// Baseline: preserves first occurrence, but repeatedly scans the input.
export function unique(values) {
  return values.filter((value, index, all) => all.indexOf(value) === index);
}
