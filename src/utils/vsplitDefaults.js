// Single source of truth for the default vertical split (sheet vs. controls).
// layout.css reads the same value through --vsplit-default-fraction, which
// applyVSplitDefaultFraction() publishes on <html> before the split initializes.
export const DEFAULT_VSPLIT_FRACTION = 0.76;

export function applyVSplitDefaultFraction() {
  if (typeof document === 'undefined') { return; }
  document.documentElement.style.setProperty('--vsplit-default-fraction', String(DEFAULT_VSPLIT_FRACTION));
}
