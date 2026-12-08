// Notification Island: Notification popups: notification view, source watching, filtering, and enqueueing.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import Pango from 'gi://Pango';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';

import {MAX_BODY_CHARS, toPlainText, truncate} from './island-constants.js';

/**
 * Mixin: methods are copied onto NotificationIslandExtension.prototype
 * (see applyMixins in extension.js). State lives on the extension instance.
 */
export class NotificationsMixin {
    _buildNotifView() {
        const view = new St.BoxLayout({style_class: 'dynisle-view', visible: false});

        this._notifIcon = new St.Icon({
            style_class: 'dynisle-icon',
            icon_size: 36,
            y_align: Clutter.ActorAlign.CENTER,
        });

        const column = new St.BoxLayout({
            style_class: 'dynisle-text',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._notifApp = new St.Label({style_class: 'dynisle-app', visible: false});
        this._notifTitle = new St.Label({style_class: 'dynisle-title'});
        this._notifBody = new St.Label({style_class: 'dynisle-body'});

        this._notifApp.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._notifTitle.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._notifBody.clutter_text.line_wrap = true;
        this._notifBody.clutter_text.ellipsize = Pango.EllipsizeMode.END;

        column.add_child(this._notifApp);
        column.add_child(this._notifTitle);
        column.add_child(this._notifBody);

        view.add_child(this._notifIcon);
        view.add_child(column);
        return view;
    }

    _startNotifications() {
        const tray = Main.messageTray;
        this._bannerBin = tray._bannerBin ?? null;
        if (this._bannerBin)
            this._bannerBin.hide();

        this._trayId = tray.connect('source-added', (_tray, source) => {
            this._watchSource(source);
        });
        for (const source of tray.getSources?.() ?? [])
            this._watchSource(source);
    }

    _stopNotifications() {
        if (this._trayId) {
            Main.messageTray.disconnect(this._trayId);
            this._trayId = 0;
        }
        for (const source of [...(this._sourceIds?.keys() ?? [])])
            this._unwatchSource(source);

        this._bannerBin?.show();
        this._bannerBin = null;
    }

    _watchSource(source) {
        if (this._sourceIds.has(source))
            return;

        const addedId = source.connect('notification-added', (_src, notification) => {
            this._onNotification(source, notification);
        });
        const destroyId = source.connect('destroy', () => {
            this._unwatchSource(source);
            this._updateIdleDot();
        });
        const ids = [addedId, destroyId];
        try {
            ids.push(source.connect('notify::count', () => this._updateIdleDot()));
        } catch (e) {
            // Optional.
        }
        this._sourceIds.set(source, ids);
    }

    _unwatchSource(source) {
        const ids = this._sourceIds?.get(source);
        if (!ids)
            return;
        this._sourceIds.delete(source);
        for (const id of ids) {
            try {
                source.disconnect(id);
            } catch (e) {
                // Finalized.
            }
        }
    }

    _isCritical(notification) {
        const critical = MessageTray.Urgency?.CRITICAL ?? 3;
        return notification.urgency >= critical;
    }

    _shouldShowNotification(source, notification) {
        if (!this._pill || !Main.sessionMode.hasNotifications)
            return false;
        if (this._isCritical(notification))
            return true;
        if (!this._desktopSettings.get_boolean('show-banners'))
            return false;
        if (source.policy?.showBanners === false)
            return false;
        if (this._fullscreenSuppressed())
            return false;
        return true;
    }

    _iconFor(source, notification) {
        const candidates = [notification.gicon, source.icon, source.getIcon?.()];
        return candidates.find(i => i instanceof Gio.Icon) ?? null;
    }

    _onNotification(source, notification) {
        if (!this._shouldShowNotification(source, notification))
            return;

        const data = {
            gicon: this._iconFor(source, notification),
            app: source.title ?? '',
            title: notification.title,
            body: notification.body,
        };
        const critical = this._isCritical(notification);

        this._enqueue({
            key: `${data.app}|${data.title}|${data.body}`,
            source: 'notification',
            type: 'notification',
            priority: critical ? 1 : 4,
            staleTtlMs: 30000,
            data,
            critical,
            timeout: this._ms(critical ? 'critical-seconds' : 'notif-seconds'),
            onActivate: () => notification.activate(),
        });
    }

    _fillNotif({gicon, iconName, app, title, body}) {
        if (gicon instanceof Gio.Icon)
            this._notifIcon.gicon = gicon;
        else
            this._notifIcon.icon_name = iconName ?? 'preferences-system-notifications-symbolic';

        this._notifApp.text = app ?? '';
        this._notifApp.visible = this._cfgBool('show-app-name') && this._notifApp.text.length > 0;
        this._notifTitle.text = toPlainText(title);

        const text = truncate(toPlainText(body), MAX_BODY_CHARS);
        this._notifBody.text = text;
        this._notifBody.visible = text.length > 0;
    }

    _setAlertShape(shape) {
        this._presentationShape = shape ?? 'banner';
        const view = this._views?.notif;
        if (!view)
            return;

        view.remove_style_class_name('dynisle-wide');
        if (this._presentationShape === 'wide') {
            view.add_style_class_name('dynisle-wide');
            this._notifIcon.icon_size = 28;
        } else {
            this._notifIcon.icon_size = 36;
        }
    }
}
