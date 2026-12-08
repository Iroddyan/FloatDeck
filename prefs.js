// Settings window for Notification Island (opens from the Extensions app).
import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {TILES, resolveTiles} from './tiles.js';

export default class NotificationIslandPrefs extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        window._settings = settings;
        window.set_default_size(640, 880);

        const page = new Adw.PreferencesPage({
            title: 'Island',
            icon_name: 'preferences-system-notifications-symbolic',
        });
        window.add(page);

        const addGroup = (title, description = '') => {
            const group = new Adw.PreferencesGroup({title, description});
            page.add(group);
            return group;
        };

        const addSpin = (group, key, title, subtitle, lower, upper, step, digits = 0) => {
            const row = new Adw.SpinRow({
                title,
                subtitle,
                digits,
                adjustment: new Gtk.Adjustment({
                    lower,
                    upper,
                    step_increment: step,
                    page_increment: step * 5,
                }),
            });
            settings.bind(key, row, 'value', Gio.SettingsBindFlags.DEFAULT);
            group.add(row);
        };

        const addSwitch = (group, key, title, subtitle = '') => {
            const row = new Adw.SwitchRow({title, subtitle});
            settings.bind(key, row, 'active', Gio.SettingsBindFlags.DEFAULT);
            group.add(row);
        };

        // --- Idle capsule ---------------------------------------------------
        const idle = addGroup(
            'Idle capsule',
            'A small pill that stays at the top of the screen when nothing is happening. ' +
            'It can show the time and an unread dot. ' +
            'Click or middle-click it to open notifications.');
        addSwitch(idle, 'idle-enabled', 'Keep the capsule on screen');
        addSwitch(idle, 'idle-show-time', 'Show the time',
            'Follows your 12 / 24-hour clock setting');
        addSwitch(idle, 'idle-show-unread', 'Show unread dot',
            'A small dot while there are unread notifications');
        addSwitch(idle, 'idle-show-modes', 'Show active modes',
            'Small glyphs at the left while Keep awake or Do not disturb is on');
        addSpin(idle, 'capsule-width', 'Width', 'Pixels. The island also grows from and shrinks to this size.', 60, 300, 2);
        addSpin(idle, 'capsule-height', 'Height', 'Pixels', 22, 60, 1);

        // --- Top bar & One UI panels ----------------------------------------
        const bar = addGroup(
            'Top bar & One UI panels',
            'Turns the GNOME top bar into a One UI-style status bar and leaves the top centre ' +
            'to the island. If the time shows twice, turn off "Show the time" in the idle capsule.');
        addSwitch(bar, 'topbar-enabled', 'Restyle the top bar');
        addSwitch(bar, 'topbar-transparent', 'Transparent background');
        addSwitch(bar, 'topbar-clock', 'Clock at the left',
            'Click it to open the calendar');
        addSwitch(bar, 'topbar-date', 'Show the date next to the clock');
        addSwitch(bar, 'topbar-notif-pill', 'Notifications capsule at the right',
            'Shows unread count and opens the notification shade');
        addSwitch(bar, 'topbar-pills', 'Rounded background on Quick Settings and Vitals');
        addSwitch(bar, 'topbar-hide-activities', 'Hide the Activities button',
            'The top-left hot corner still opens the overview');
        addSwitch(bar, 'topbar-oneui-panels', 'Use floating One UI panels',
            'Replaces GNOME Quick Settings, Notification shade, and Calendar');
        const deviceName = new Adw.EntryRow({
            title: 'Device card title (empty = auto-detect hardware)',
        });
        settings.bind('panel-device-name', deviceName, 'text', Gio.SettingsBindFlags.DEFAULT);
        bar.add(deviceName);

        // --- Behaviour ------------------------------------------------------
        const behaviour = addGroup('Behaviour');
        addSwitch(behaviour, 'queue-notifications', 'Queue notifications',
            'Show them one after another instead of replacing the current one. Critical ones jump the queue.');
        addSwitch(behaviour, 'media-popups', 'Now playing pop-ups',
            'Show the island when a track starts or changes');
        addSwitch(behaviour, 'media-on-pause', 'Also pop up on pause');
        addSwitch(behaviour, 'show-app-name', 'Show app name in notifications');
        addSwitch(behaviour, 'springy', 'Springy animation',
            'A slight overshoot when the island grows. Off gives a smooth glide.');
        addSwitch(behaviour, 'show-in-fullscreen', 'Keep the island visible in full-screen apps',
            'The island remains part of the screen, so it appears in screenshots while visible.');

        // --- Timing ---------------------------------------------------------
        const timing = addGroup('How long each pop-up stays', 'In seconds. Hovering the island pauses the timer.');
        addSpin(timing, 'notif-seconds', 'Notifications', '', 1, 60, 0.5, 1);
        addSpin(timing, 'critical-seconds', 'Critical notifications', '', 1, 120, 0.5, 1);
        addSpin(timing, 'media-seconds', 'Now playing', '', 1, 60, 0.5, 1);
        addSpin(timing, 'osd-seconds', 'Volume and brightness', '', 0.5, 10, 0.1, 1);
        addSpin(timing, 'drive-seconds', 'Drive events', '', 1, 30, 0.5, 1);

        // --- Position and size ----------------------------------------------
        const layout = addGroup('Position and size', 'Pixels.');
        addSpin(layout, 'top-margin', 'Distance from the top', '', 0, 120, 1);
        addSpin(layout, 'notif-width', 'Notification width', '', 240, 700, 10);
        addSpin(layout, 'media-width', 'Now playing width', '', 280, 700, 10);
        addSpin(layout, 'osd-width', 'Volume / brightness OSD width', '', 220, 500, 10);

        // --- Appearance -----------------------------------------------------
        const look = addGroup('Appearance');
        addSpin(look, 'corner-radius', 'Island corner radius',
            'Pixels. Set to 0 to keep automatic rounding.', 0, 40, 1);
        const font = new Adw.EntryRow({title: 'Font family (empty = system font)'});
        settings.bind('font-family', font, 'text', Gio.SettingsBindFlags.DEFAULT);
        look.add(font);

        // --- Preview --------------------------------------------------------
        const test = addGroup('Try it');
        const row = new Adw.ActionRow({
            title: 'Send a test notification',
            subtitle: 'Runs notify-send',
        });
        const button = new Gtk.Button({label: 'Send', valign: Gtk.Align.CENTER});
        button.connect('clicked', () => {
            try {
                Gio.Subprocess.new(
                    ['notify-send', 'Notification Island', 'Hey, are you free tonight?'],
                    Gio.SubprocessFlags.NONE);
            } catch (e) {
                console.error('notify-send failed', e);
            }
        });
        row.add_suffix(button);
        row.activatable_widget = button;
        test.add(row);

        this._addQuickSettingsPage(window, settings);
    }

    // Tile editor: show / hide, reorder, and pick the tiles kept in the compact view.
    _addQuickSettingsPage(window, settings) {
        const page = new Adw.PreferencesPage({
            title: 'Quick Settings',
            icon_name: 'view-grid-symbolic',
        });
        window.add(page);

        const view = new Adw.PreferencesGroup({title: 'View'});
        page.add(view);
        const compact = new Adw.SwitchRow({
            title: 'Open in compact view',
            subtitle: 'Also changes when you use the resize button in the panel header',
        });
        settings.bind('qs-compact', compact, 'active', Gio.SettingsBindFlags.DEFAULT);
        view.add(compact);

        const group = new Adw.PreferencesGroup({
            title: 'Tiles',
            description: 'Choose which tiles appear, their order, and which stay in the compact view. ' +
                'Changes apply the next time the panel opens.',
        });
        page.add(group);

        const state = resolveTiles(
            settings.get_strv('qs-tile-order'),
            settings.get_strv('qs-tiles-hidden'),
            settings.get_strv('qs-compact-tiles'));
        let order = [...state.order];
        const hidden = new Set(settings.get_strv('qs-tiles-hidden'));
        const small = new Set(settings.get_strv('qs-compact-tiles'));

        const save = () => {
            settings.set_strv('qs-tile-order', order);
            settings.set_strv('qs-tiles-hidden', order.filter(id => hidden.has(id)));
            settings.set_strv('qs-compact-tiles', order.filter(id => small.has(id)));
        };

        let rows = [];
        const render = () => {
            for (const row of rows)
                group.remove(row);
            rows = [];

            order.forEach((id, index) => {
                const tile = TILES.find(t => t.id === id);
                if (!tile)
                    return;
                const row = new Adw.ActionRow({title: tile.label, icon_name: tile.icon});

                const compactToggle = new Gtk.ToggleButton({
                    icon_name: 'view-restore-symbolic',
                    tooltip_text: 'Keep in the compact view',
                    valign: Gtk.Align.CENTER,
                    active: small.has(id),
                    sensitive: !hidden.has(id),
                    css_classes: ['flat'],
                });
                compactToggle.connect('toggled', () => {
                    if (compactToggle.active)
                        small.add(id);
                    else
                        small.delete(id);
                    save();
                });

                const visible = new Gtk.Switch({
                    valign: Gtk.Align.CENTER,
                    active: !hidden.has(id),
                    tooltip_text: 'Show this tile',
                });
                visible.connect('notify::active', () => {
                    if (visible.active)
                        hidden.delete(id);
                    else
                        hidden.add(id);
                    compactToggle.sensitive = visible.active;
                    save();
                });

                const move = (icon, delta, tip) => {
                    const button = new Gtk.Button({
                        icon_name: icon,
                        tooltip_text: tip,
                        valign: Gtk.Align.CENTER,
                        css_classes: ['flat'],
                        sensitive: index + delta >= 0 && index + delta < order.length,
                    });
                    button.connect('clicked', () => {
                        const target = index + delta;
                        [order[index], order[target]] = [order[target], order[index]];
                        save();
                        render();
                    });
                    return button;
                };

                row.add_suffix(move('go-up-symbolic', -1, 'Move up'));
                row.add_suffix(move('go-down-symbolic', 1, 'Move down'));
                row.add_suffix(compactToggle);
                row.add_suffix(visible);
                group.add(row);
                rows.push(row);
            });
        };
        render();
    }
}
