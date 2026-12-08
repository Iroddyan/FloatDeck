// Notification Island: Drive mount / unmount popups.
import Gio from 'gi://Gio';

/**
 * Mixin: methods are copied onto NotificationIslandExtension.prototype
 * (see applyMixins in extension.js). State lives on the extension instance.
 */
export class DrivesMixin {
    _startDrives() {
        this._volumeMonitor = Gio.VolumeMonitor.get();
        this._mountIds = [
            this._volumeMonitor.connect('mount-added', (_m, mount) => this._onMount(mount, true)),
            this._volumeMonitor.connect('mount-removed', (_m, mount) => this._onMount(mount, false)),
        ];
    }

    _stopDrives() {
        for (const id of this._mountIds ?? [])
            this._volumeMonitor?.disconnect(id);
        this._mountIds = null;
        this._volumeMonitor = null;
    }

    _onMount(mount, added) {
        if (!this._canPopup())
            return;

        let name = '';
        let icon = null;
        let location = null;
        try {
            if (mount.is_shadowed())
                return;
            name = mount.get_name();
            icon = mount.get_icon();
            location = added ? mount.get_default_location() : null;
        } catch (e) {
            return;
        }

        const open = location ? () => {
            Gio.AppInfo.launch_default_for_uri_async(location.get_uri(), null, null, null);
        } : null;

        this._enqueue({
            key: `drive|${added}|${name}`,
            source: 'drive',
            type: 'connection',
            priority: 3,
            staleTtlMs: 4000,
            data: {
                gicon: icon,
                iconName: 'drive-harddisk-symbolic',
                app: 'Storage',
                title: added ? 'Drive mounted' : 'Drive unmounted',
                body: name,
            },
            critical: false,
            timeout: this._ms('drive-seconds'),
            onActivate: open,
        });
    }
}
