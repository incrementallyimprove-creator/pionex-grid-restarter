# Restart fallback TP / SL defaults

The restarter copies the take-profit and stop-loss settings from the last profitable finished futures-grid template whenever those values are present.

Only when a template value is missing or an empty string, the restart fallback uses:
- Take profit: `0.0015`, representing **+0.15%** in the Pionex ratio format.
- Stop loss: `-0.51`, representing **-51%** in the Pionex ratio format.

These are fallback values, not overrides. Existing template TP/SL values continue to be copied unchanged, except that a positive stop-loss value is normalized to its negative form as before. If only one value is missing, only that value receives its default.

The restarter self-test covers both missing-value defaults, a partially missing template, and preservation of explicitly supplied template settings.
