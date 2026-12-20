// What to show next to an integrity event.
// Only a real detector score is shown as a percentage.
// Rule-based events show their duration instead.

export function evidenceLabel(event) {
    if (
        Number.isFinite(event?.confidence) &&
        event.basis !== 'rule'
    ) {
        return `${Math.round(
            event.confidence * 100
        )}%`;
    }

    if (Number.isFinite(event?.durationMs)) {
        return `${Math.round(
            event.durationMs / 1000
        )}s sustained`;
    }

    return event?.basis === 'rule'
        ? 'rule-based'
        : '';
}