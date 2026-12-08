// Notification Island: state arbiter for live activities and temporary alerts.
import {ActivityLane, createActivity, isActivityExpired} from './island-activity.js';

const DEFAULT_MAX_SLOTS = 3;
const MAX_LAYOUT_SLOTS = 3;
const DEFAULT_QUEUE_LIMIT = 8;

function positiveInteger(value, fallback) {
    return Number.isInteger(value) && value > 0 ? value : fallback;
}

function compareAlerts(a, b) {
    return a.activity.priority - b.activity.priority ||
        a.enqueuedAt - b.enqueuedAt ||
        a.sequence - b.sequence;
}

function modulo(value, divisor) {
    return ((value % divisor) + divisor) % divisor;
}

function alertQueueTtl(input) {
    return Number.isFinite(input.queueTtlMs) && input.queueTtlMs > 0
        ? input.queueTtlMs : null;
}

function alertQueueExpiry(input, now) {
    if (Number.isFinite(input.queueExpiresAt))
        return input.queueExpiresAt;
    if (Number.isFinite(input.expiresAt))
        return input.expiresAt;
    const ttl = alertQueueTtl(input);
    return ttl === null ? null : now + ttl;
}

function shouldPreempt(incoming, current) {
    if (!current)
        return true;
    if (incoming.critical)
        return true;
    return !current.activity.critical &&
        (incoming.immediate || incoming.priority < current.activity.priority);
}

/**
 * Owns activity state and resolves it to a renderer-neutral view description.
 * It does not create actors, start timers, or animate the island.
 */
export class ActivityArbiter {
    constructor({maxSlots = DEFAULT_MAX_SLOTS, queueLimit = DEFAULT_QUEUE_LIMIT,
        now = () => Date.now()} = {}) {
        this._maxSlots = Math.min(MAX_LAYOUT_SLOTS,
            positiveInteger(maxSlots, DEFAULT_MAX_SLOTS));
        this._queueLimit = positiveInteger(queueLimit, DEFAULT_QUEUE_LIMIT);
        this._now = typeof now === 'function' ? now : () => Date.now();

        this._liveActivities = new Map();
        this._expandedId = null;
        this._currentAlert = null;
        this._alertQueue = [];
        this._rotationOffset = 0;
        this._nextAlertSequence = 0;
        this._listeners = new Set();
    }

    subscribe(listener, notifyImmediately = true) {
        if (typeof listener !== 'function')
            throw new TypeError('Arbiter listener must be a function');

        this._listeners.add(listener);
        if (notifyImmediately)
            listener(this.resolveView());

        return () => this._listeners.delete(listener);
    }

    upsertLive(input) {
        if (!input || typeof input !== 'object')
            throw new TypeError('Activity data must be an object');

        const now = this._now();
        this._syncExpiration(now);
        const previous = this._liveActivities.get(input.id) ?? null;
        if ((input.lane ?? previous?.lane) !== ActivityLane.LIVE)
            throw new TypeError('Live activities must use the live lane');
        const activity = createActivity(input, previous, now);
        if (activity.lane !== ActivityLane.LIVE)
            throw new TypeError('Live activities must use the live lane');

        this._liveActivities.set(activity.id, activity);
        if (!previous || activity.priority < previous.priority ||
            activity.recencyAt > previous.recencyAt)
            this._rotationOffset = 0;

        this._notify();
        return activity;
    }

    touchLive(id) {
        const previous = this._liveActivities.get(id);
        if (!previous)
            return false;

        const now = this._now();
        this.upsertLive({...previous, updatedAt: now, recencyAt: now});
        return true;
    }

    endLive(id) {
        const removed = this._liveActivities.delete(id);
        if (!removed)
            return false;

        if (this._expandedId === id)
            this._expandedId = null;

        this._syncExpiration(this._now());
        this._notify();
        return true;
    }

    enqueueAlert(input) {
        if (input?.lane !== ActivityLane.ALERT && input?.lane !== ActivityLane.FEEDBACK)
            throw new TypeError('Alerts must use the alert or feedback lane');

        const now = this._now();
        this._syncExpiration(now);

        const current = this._currentAlert;
        if (current?.activity.id === input.id) {
            current.activity = createActivity({...input, expiresAt: null}, current.activity, now);
            this._notify();
            return current.activity;
        }

        const queuedIndex = this._alertQueue.findIndex(entry => entry.activity.id === input.id);
        if (queuedIndex >= 0) {
            const [entry] = this._alertQueue.splice(queuedIndex, 1);
            entry.activity = createActivity({...input, expiresAt: null}, entry.activity, now);
            entry.expiresAt = alertQueueExpiry(input, now);
            entry.queueTtlMs = alertQueueTtl(input);
            if (shouldPreempt(entry.activity, this._currentAlert)) {
                if (this._currentAlert && !this._currentAlert.activity.critical)
                    this._requeueCurrent(now);
                this._currentAlert = entry;
            } else if (!this._currentAlert) {
                this._currentAlert = entry;
            } else {
                this._insertAlert(entry);
            }
            this._trimQueue();
            this._notify();
            return entry.activity;
        }

        const activity = createActivity({...input, expiresAt: null}, null, now);
        const entry = {
            activity,
            enqueuedAt: now,
            expiresAt: alertQueueExpiry(input, now),
            queueTtlMs: alertQueueTtl(input),
            sequence: this._nextAlertSequence++,
        };

        if (!this._currentAlert) {
            this._currentAlert = entry;
        } else if (shouldPreempt(activity, this._currentAlert)) {
            if (!this._currentAlert.activity.critical)
                this._requeueCurrent(now);
            this._currentAlert = entry;
        } else {
            this._insertAlert(entry);
        }

        this._trimQueue();
        this._notify();
        return activity;
    }

    completeAlert(id = null, revision = null) {
        if (!this._currentAlert ||
            (id !== null && this._currentAlert.activity.id !== id) ||
            (revision !== null && this._currentAlert.activity.revision !== revision))
            return false;

        this._currentAlert = null;
        this._syncExpiration(this._now());
        this._notify();
        return true;
    }

    dismissAlert(id = null, revision = null) {
        return this.completeAlert(id, revision);
    }

    clearAlerts() {
        const preserveCritical = this._currentAlert?.activity.critical ?? false;
        if ((!this._currentAlert || preserveCritical) && this._alertQueue.length === 0)
            return false;
        if (!preserveCritical)
            this._currentAlert = null;
        this._alertQueue.length = 0;
        this._notify();
        return true;
    }

    sweepExpired() {
        const changed = this._syncExpiration(this._now());
        if (changed)
            this._notify();
        return changed;
    }

    scrollLive(direction = 1) {
        const ranked = this._rankedLive(this._now());
        if (ranked.length <= this._maxSlots || !Number.isFinite(direction) || direction === 0)
            return false;

        this._rotationOffset = modulo(
            this._rotationOffset + Math.sign(direction), ranked.length);
        this._notify();
        return true;
    }

    expandLive(id) {
        const expired = this._syncExpiration(this._now());
        if (!this._liveActivities.has(id) || this._expandedId === id) {
            if (expired)
                this._notify();
            return false;
        }

        this._expandedId = id;
        this._notify();
        return true;
    }

    collapseExpanded() {
        if (this._expandedId === null)
            return false;

        this._expandedId = null;
        this._notify();
        return true;
    }

    resolveView() {
        const now = this._now();
        const ranked = this._rankedLive(now);
        const expandedActivity = ranked.find(activity => activity.id === this._expandedId) ?? null;
        const offset = ranked.length > this._maxSlots
            ? modulo(this._rotationOffset, ranked.length) : 0;
        const visible = [];

        for (let i = 0; i < Math.min(this._maxSlots, ranked.length); i++)
            visible.push(ranked[(offset + i) % ranked.length]);

        const currentAlert = this._currentAlert?.activity ?? null;
        const queuedAlerts = this._alertQueue
            .filter(entry => entry.expiresAt === null || entry.expiresAt > now)
            .slice()
            .sort(compareAlerts)
            .map(entry => entry.activity);

        const mode = currentAlert ? 'takeover' : expandedActivity ? 'expanded'
            : ranked.length ? 'live' : 'idle';

        return Object.freeze({
            mode,
            presentation: currentAlert ? (currentAlert.shape ?? 'banner') : (expandedActivity ? 'expanded'
                : ranked.length > 1 ? 'minimal' : ranked.length ? 'compact' : 'idle'),
            maxSlots: this._maxSlots,
            slots: Object.freeze({
                attached: visible[0] ?? null,
                detachedLeft: visible[1] ?? null,
                detachedRight: visible[2] ?? null,
            }),
            liveActivities: Object.freeze(ranked),
            liveCount: ranked.length,
            overflowCount: Math.max(0, ranked.length - this._maxSlots),
            rotationOffset: offset,
            expandedId: expandedActivity?.id ?? null,
            expandedActivity,
            currentAlert,
            queuedAlerts: Object.freeze(queuedAlerts),
        });
    }

    dispose() {
        this._liveActivities.clear();
        this._expandedId = null;
        this._currentAlert = null;
        this._alertQueue.length = 0;
        this._rotationOffset = 0;
        this._nextAlertSequence = 0;
        this._listeners.clear();
    }

    _rankedLive(now) {
        return [...this._liveActivities.values()]
            .filter(activity => !isActivityExpired(activity, now))
            .sort((a, b) => a.priority - b.priority ||
                b.recencyAt - a.recencyAt ||
                b.startedAt - a.startedAt ||
                a.id.localeCompare(b.id));
    }

    _syncExpiration(now) {
        let changed = false;

        for (const [id, activity] of this._liveActivities) {
            if (isActivityExpired(activity, now)) {
                this._liveActivities.delete(id);
                if (this._expandedId === id)
                    this._expandedId = null;
                changed = true;
            }
        }

        const remaining = this._alertQueue
            .filter(entry => entry.expiresAt === null || entry.expiresAt > now);
        if (remaining.length !== this._alertQueue.length)
            changed = true;
        this._alertQueue = remaining;
        this._sortQueue();

        if (!this._currentAlert && this._alertQueue.length > 0) {
            this._currentAlert = this._alertQueue.shift() ?? null;
            changed = true;
        }

        return changed;
    }

    _insertAlert(entry) {
        this._alertQueue.push(entry);
        this._sortQueue();
    }

    _requeueCurrent(now) {
        const current = this._currentAlert;
        if (!current)
            return;
        current.enqueuedAt = now;
        current.expiresAt = current.queueTtlMs === null
            ? null : now + current.queueTtlMs;
        this._insertAlert(current);
    }

    _sortQueue() {
        this._alertQueue.sort(compareAlerts);
    }

    _trimQueue() {
        while (this._alertQueue.length > this._queueLimit) {
            let victim = -1;
            for (let i = this._alertQueue.length - 1; i >= 0; i--) {
                if (!this._alertQueue[i].activity.critical) {
                    victim = i;
                    break;
                }
            }

            // Critical alerts are never discarded, even if they exceed the cap.
            if (victim < 0)
                break;
            this._alertQueue.splice(victim, 1);
        }
    }

    _notify() {
        const view = this.resolveView();
        for (const listener of [...this._listeners]) {
            try {
                listener(view);
            } catch (error) {
                console.error('[Notification Island] arbiter listener failed', error);
            }
        }
    }
}
