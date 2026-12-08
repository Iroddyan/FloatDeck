// Notification Island: Popup scheduler: auto-dismiss timer, notification queue, settle back to rest state.
import GLib from 'gi://GLib';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {ActivityLane} from './island-activity.js';

/**
 * Mixin: methods are copied onto NotificationIslandExtension.prototype
 * (see applyMixins in extension.js). State lives on the extension instance.
 */
export class QueueMixin {
    _presentCompact() {
        this._present('compact', 0, () => this._raisePlayer(this._mediaEntry), false);
    }

    _settle(restoreExpanded = false) {
        this._clearTimer();
        this._mediaPopupEntry = null;
        this._refreshActive();

        const expanded = restoreExpanded ? this._arbiter?.resolveView().expandedActivity : null;
        const expandedPlayerName = expanded?.type === 'media'
            ? expanded.attributes.playerName : null;
        const expandedEntry = expandedPlayerName
            ? this._players?.get(expandedPlayerName) ?? null : null;
        if (expandedEntry?.snap && expandedEntry.activityKey && this._canPopup()) {
            this._expandMedia(this._ms('media-seconds'), expandedEntry, true);
            return;
        }

        this._arbiter?.collapseExpanded();
        this._refreshActive();
        if (this._restKind() === 'compact')
            this._presentCompact();
        else
            this._collapseToIdle();
    }

    _startTimer(ms) {
        this._clearTimer();
        if (!(ms > 0))
            return;
        this._timerHasDuration = true;
        this._timerRemainingMs = Math.max(Math.round(ms), 1);
        this._scheduleTimer(this._timerRemainingMs);
    }

    _scheduleTimer(ms) {
        const alertId = this._currentAlertId;
        const alertRevision = this._currentAlertRevision;
        const duration = Math.max(Math.round(ms), 1);
        this._timerRemainingMs = duration;
        this._timerDeadline = this._now() + duration;
        this._timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, duration, () => {
            this._timeoutId = 0;
            this._timerHasDuration = false;
            this._timerRemainingMs = 0;
            this._timerDeadline = 0;
            if (alertId)
                this._advance(alertId, alertRevision);
            else
                this._advance();
            return GLib.SOURCE_REMOVE;
        });
    }

    _clearTimer() {
        this._removeSource('_timeoutId');
        this._timerHasDuration = false;
        this._timerRemainingMs = 0;
        this._timerDeadline = 0;
    }

    _pauseTimer() {
        if (!this._timerHasDuration || !this._timeoutId)
            return;
        this._timerRemainingMs = Math.max(this._timerDeadline - this._now(), 0);
        this._removeSource('_timeoutId');
        this._timerDeadline = 0;
    }

    _resumeTimer() {
        if (!this._timerHasDuration || this._timeoutId)
            return;
        if (this._timerRemainingMs <= 0) {
            const alertId = this._currentAlertId;
            const revision = this._currentAlertRevision;
            this._timerHasDuration = false;
            if (alertId)
                this._advance(alertId, revision);
            else
                this._advance();
            return;
        }
        this._scheduleTimer(this._timerRemainingMs);
    }

    _advance(alertId = null, revision = null) {
        if (this._currentAlertId) {
            if ((alertId !== null && alertId !== this._currentAlertId) ||
                (revision !== null && revision !== this._currentAlertRevision))
                return;

            const currentId = this._currentAlertId;
            const currentRevision = this._currentAlertRevision;
            this._clearTimer();
            if (this._arbiter?.completeAlert(currentId, currentRevision))
                this._syncAlertPresentation();
            return;
        }

        if (this._popup)
            this._settle();
    }

    _showItem(item) {
        if (item.kind === 'osd') {
            this._fillOsd(item.data);
            this._present('osd', item.timeout, null, false);
            this._current = item;
            return;
        }

        this._setAlertShape(item.shape);
        this._fillNotif(item.data);
        this._present('notif', item.timeout, item.onActivate);
        this._current = item;
    }

    _alertIdFor(key) {
        return `alert:${String(key)}`;
    }

    _enqueue(item) {
        const id = this._alertIdFor(item.key);
        const lane = item.lane ?? (item.feedback ? ActivityLane.FEEDBACK : ActivityLane.ALERT);
        const priority = item.priority ?? (item.critical ? 1
            : item.kind === 'osd' || lane === ActivityLane.FEEDBACK ? 2
                : item.type === 'connection' ? 3 : 4);
        item.shape ??= item.kind === 'osd' ? 'level'
            : item.type === 'connection' ? 'wide' : 'banner';
        const staleTtlMs = item.staleTtlMs ?? (priority === 2 ? 1500
            : priority === 3 ? 4000 : 30000);

        this._alertItems.set(id, item);
        if (!this._cfgBool('queue-notifications')) {
            const active = this._arbiter.resolveView().currentAlert;
            if (!active?.critical) {
                this._clearTimer();
                this._currentAlertId = null;
                this._currentAlertRevision = 0;
                this._current = null;
            }
            this._arbiter.clearAlerts();
        }

        this._arbiter.enqueueAlert({
            id,
            source: item.source ?? 'island',
            type: item.type ?? (item.kind === 'osd' ? 'osd' : 'notification'),
            lane,
            priority,
            critical: item.critical,
            immediate: item.immediate ?? item.kind === 'osd',
            shape: item.shape,
            durationMs: item.timeout,
            queueTtlMs: item.critical ? null : staleTtlMs,
            attributes: {key: item.key},
            state: {kind: item.kind ?? 'notification', content: item.data},
            actions: item.onActivate ? {activate: item.onActivate} : {},
        });

        this._pruneAlertItems();
        this._syncAlertPresentation();
    }

    _syncAlertPresentation() {
        if (!this._arbiter)
            return;

        let activity = this._arbiter.resolveView().currentAlert;
        while (activity && !this._alertItems.has(activity.id)) {
            this._arbiter.completeAlert(activity.id, activity.revision);
            activity = this._arbiter.resolveView().currentAlert;
        }

        if (!activity) {
            const wasShowingAlert = this._currentAlertId !== null;
            this._clearTimer();
            this._currentAlertId = null;
            this._currentAlertRevision = 0;
            this._current = null;
            this._pruneAlertItems();
            if (wasShowingAlert || this._popup)
                this._settle(wasShowingAlert);
            return;
        }

        if (activity.id === this._currentAlertId &&
            activity.revision === this._currentAlertRevision)
            return;

        const item = this._alertItems.get(activity.id);
        this._clearTimer();
        this._currentAlertId = activity.id;
        this._currentAlertRevision = activity.revision;
        this._showItem(item);
        this._pruneAlertItems();
    }

    _pruneAlertItems() {
        if (!this._alertItems || !this._arbiter)
            return;

        const view = this._arbiter.resolveView();
        const retained = new Set(view.queuedAlerts.map(activity => activity.id));
        if (view.currentAlert)
            retained.add(view.currentAlert.id);
        for (const id of this._alertItems.keys()) {
            if (!retained.has(id))
                this._alertItems.delete(id);
        }
    }

    _canPopup() {
        if (!this._pill)
            return false;
        if (!Main.sessionMode.hasNotifications || Main.sessionMode.isLocked)
            return false;
        if (this._fullscreenSuppressed())
            return false;
        return true;
    }
}
