// Notification Island top bar facade.
import {TopBarLifecycleMixin} from './topbar-lifecycle.js';
import {TopBarWidgetsMixin} from './topbar-widgets.js';
import {TopBarIntegrationMixin} from './topbar-integration.js';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

function applyMixins(target, ...mixins) {
    for (const mixin of mixins) {
        for (const key of Reflect.ownKeys(mixin.prototype)) {
            if (key === 'constructor')
                continue;
            if (Object.prototype.hasOwnProperty.call(target.prototype, key))
                throw new Error(`Top bar duplicate method ${String(key)} in ${mixin.name}`);
            Object.defineProperty(target.prototype, key,
                Object.getOwnPropertyDescriptor(mixin.prototype, key));
        }
    }
}

export class TopBar {
    constructor(settings, panelManager) {
        this._settings = settings;
        this._panels = panelManager;
        this._settingsId = 0;
        this._interface = null;
        this._interfaceId = 0;
        this._lateId = 0;
        this._trayIds = [];
        this._sourceSignals = new Map();
        this._reset();
    }

    enable() {
        this._interface = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
        this._interfaceId = this._interface.connect(
            'changed::clock-format', () => this._tick());

        this._settingsId = this._settings.connect('changed', (_s, key) => {
            if (key.startsWith('topbar-') || key === 'capsule-width')
                this._apply();
        });

        this._apply();

        this._lateId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 2500, () => {
            this._lateId = 0;
            if (this._applied && this._settings?.get_boolean('topbar-pills'))
                this._safely('pills', () => this._stylePills());
            return GLib.SOURCE_REMOVE;
        });
    }

    disable() {
        if (this._lateId) {
            GLib.Source.remove(this._lateId);
            this._lateId = 0;
        }
        if (this._settingsId) {
            this._settings?.disconnect(this._settingsId);
            this._settingsId = 0;
        }
        this._revert();
        if (this._interfaceId) {
            this._interface?.disconnect(this._interfaceId);
            this._interfaceId = 0;
        }
        this._interface = null;
        this._settings = null;
        this._panels = null;
    }
}

applyMixins(TopBar, TopBarLifecycleMixin, TopBarWidgetsMixin, TopBarIntegrationMixin);
