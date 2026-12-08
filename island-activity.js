// Notification Island: source-neutral activity records used by the arbiter.

export const ActivityLane = Object.freeze({
    LIVE: 'live',
    ALERT: 'alert',
    FEEDBACK: 'feedback',
});

const VALID_LANES = new Set(Object.values(ActivityLane));

function copyObject(value, fallback = {}) {
    if (value === undefined || value === null)
        value = fallback;
    if (typeof value !== 'object' || Array.isArray(value))
        throw new TypeError('Activity fields must be objects');
    return Object.freeze({...value});
}

function timestamp(value, fallback) {
    return Number.isFinite(value) ? value : fallback;
}

/**
 * Immutable envelope shared by persistent activities and temporary alerts.
 * Source-specific content stays in attributes/state; actors stay in renderers.
 */
export class ActivityRecord {
    constructor(input, previous = null, now = Date.now()) {
        if (!input || typeof input !== 'object')
            throw new TypeError('Activity data must be an object');

        const id = input.id ?? previous?.id;
        const source = input.source ?? previous?.source;
        const type = input.type ?? previous?.type;
        const lane = input.lane ?? previous?.lane;

        if (typeof id !== 'string' || !id)
            throw new TypeError('Activity id must be a non-empty stable string');
        if (typeof source !== 'string' || !source)
            throw new TypeError('Activity source must be a non-empty string');
        if (typeof type !== 'string' || !type)
            throw new TypeError('Activity type must be a non-empty string');
        if (!VALID_LANES.has(lane))
            throw new TypeError(`Unsupported activity lane: ${lane}`);

        const priority = input.priority ?? previous?.priority ?? 100;
        if (!Number.isFinite(priority))
            throw new TypeError('Activity priority must be a finite number');

        const startedAt = timestamp(input.startedAt, previous?.startedAt ?? now);
        const updatedAt = timestamp(input.updatedAt, now);
        const recencyAt = timestamp(input.recencyAt, previous?.recencyAt ?? startedAt);
        const expiresAt = input.expiresAt === undefined
            ? previous?.expiresAt ?? null
            : timestamp(input.expiresAt, null);
        const durationMs = input.durationMs === undefined
            ? previous?.durationMs ?? null
            : timestamp(input.durationMs, null);

        this.id = id;
        this.source = source;
        this.type = type;
        this.lane = lane;
        // Lower numeric values sort ahead of higher values.
        this.priority = priority;
        this.revision = previous ? previous.revision + 1 : 1;
        this.startedAt = startedAt;
        this.updatedAt = updatedAt;
        this.recencyAt = recencyAt;
        this.expiresAt = expiresAt;
        this.durationMs = durationMs;
        this.shape = input.shape ?? previous?.shape ?? null;
        this.critical = input.critical === undefined
            ? previous?.critical ?? false : Boolean(input.critical);
        const previousImmediate = previous?.lane === lane
            ? previous.immediate : lane === ActivityLane.FEEDBACK;
        this.immediate = input.immediate === undefined
            ? previousImmediate : Boolean(input.immediate);
        this.attributes = copyObject(input.attributes, previous?.attributes);
        this.state = copyObject(input.state, previous?.state);
        this.actions = copyObject(input.actions, previous?.actions);

        Object.freeze(this);
    }
}

export function createActivity(input, previous = null, now = Date.now()) {
    return new ActivityRecord(input, previous, now);
}

export function isActivityExpired(activity, now = Date.now()) {
    return !activity.critical && activity.expiresAt !== null && activity.expiresAt <= now;
}
