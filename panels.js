// One UI floating panel manager facade. Panel behavior is implemented by concern mixins.
import {PanelCoreMixin} from './panels-core.js';
import {QuickSettingsMixin} from './panels-quick-settings.js';
import {MiniViewsMixin} from './panels-mini-views.js';
import {NotificationsCalendarMixin} from './panels-notifications-calendar.js';
import {ModesMixin} from './panels-modes.js';
import {SheetsMixin} from './panels-sheets.js';
import {FloatMixin} from './panels-float.js';
import {AboutMixin} from './panels-about.js';

function applyMixins(target, ...mixins) {
    for (const mixin of mixins) {
        for (const key of Reflect.ownKeys(mixin.prototype)) {
            if (key === 'constructor')
                continue;
            if (Object.prototype.hasOwnProperty.call(target.prototype, key))
                throw new Error(`One UI panel manager duplicate method ${String(key)} in ${mixin.name}`);
            Object.defineProperty(target.prototype, key,
                Object.getOwnPropertyDescriptor(mixin.prototype, key));
        }
    }
}

export class OneUIPanelManager {
    constructor(settings, onOsdFeedback, getActiveMedia = null) {
        this._settings = settings;
        this._onOsd = onOsdFeedback;
        this._getActiveMedia = getActiveMedia;
        this._activeKind = null;
        this._container = null;
        this._backdrop = null;
        this._calMonthOffset = 0;
        this._calSelectedDay = null;
        this._qsCompact = false;
        this._eventSource = null;
        this._eventSourceId = 0;
        this._triggers = new Map();
        this._anchor = null;
        this._ddc = null;
        this._ddcCancellable = null;
        this._inhibitCookie = 0;
        this._inhibitPending = false;
        this._keepAwakeWanted = false;
        this._qsView = null;
        this._nm = null;
        this._nmCancellable = null;
        this._prefs = {};
        this._btBusy = new Set();
        this._wifiBusy = '';
        this._dnsBusy = false;
        this._dnsFailed = false;
        this._dnsAutoAddr = '';
        this._expandedNotifGroups = new Set();
        this._gsettingsCache = new Map();
        this._pendingTransition = null;
        this._ghost = null;
        this._underlay = null;
        this._scrim = null;
        this._shownView = null;
        this._settingsId = 0;
        this._mediaListeners = new Set();
        this._onModesChanged = null;
        this._modeTimerId = 0;
        this._bannersId = 0;
        this._audioMixer = null;
        this._audioIds = null;
        this._audioSignals = [];
        this._floats = new Map();
        this._floatSeq = 0;
    }

    // The island calls this whenever its tracked media state changes, so the media card
    // can follow along without a timer of its own.
    notifyMedia() {
        for (const listener of [...this._mediaListeners])
            listener();
    }

    _watchMedia(listener) {
        this._mediaListeners.add(listener);
        return () => this._mediaListeners.delete(listener);
    }
}

applyMixins(OneUIPanelManager, PanelCoreMixin, QuickSettingsMixin, MiniViewsMixin, NotificationsCalendarMixin,
    ModesMixin, SheetsMixin, FloatMixin, AboutMixin);
