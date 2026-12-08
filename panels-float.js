// One UI panel manager methods grouped by concern; state stays on OneUIPanelManager.
// Small floating labels drawn over the panels: header tooltips and slider readouts.
import GLib from 'gi://GLib';
import St from 'gi://St';
import {EASE_IN_QUAD, EASE_OUT_QUAD} from './panels-shared.js';

const TOOLTIP_DELAY_MS = 450;
const FLOAT_GAP = 8;
const FLOAT_EDGE = 8;

export class FloatMixin {
    // Shows (or moves) the label registered under `key`. (stageX, stageY) is the anchor
    // point in stage coordinates; the label is centred on it, above by default or below.
    _floatShow(key, text, stageX, stageY, below = false) {
        const backdrop = this._backdrop;
        if (!backdrop || !this._floats)
            return;

        let label = this._floats.get(key);
        if (!label) {
            label = new St.Label({style_class: 'oneui-bubble', reactive: false, opacity: 0});
            label.connect('destroy', () => {
                if (this._floats?.get(key) === label)
                    this._floats.delete(key);
            });
            backdrop.add_child(label);
            this._floats.set(key, label);
        }
        label.text = text;

        const [, width] = label.get_preferred_width(-1);
        const [, height] = label.get_preferred_height(width);
        const [ok, lx, ly] = backdrop.transform_stage_point(stageX, stageY);
        if (!ok)
            return;

        const maxX = Math.max(backdrop.width - width - FLOAT_EDGE, FLOAT_EDGE);
        const x = Math.min(Math.max(lx - width / 2, FLOAT_EDGE), maxX);
        const y = below ? ly + FLOAT_GAP : ly - height - FLOAT_GAP;
        label.set_position(Math.round(x), Math.round(Math.max(y, FLOAT_EDGE)));

        label.remove_transition('opacity');
        if (!this._animationsOn()) {
            label.opacity = 255;
            return;
        }
        label.ease({opacity: 255, duration: 120, mode: EASE_OUT_QUAD});
    }

    _floatHide(key, instant = false) {
        const label = this._floats?.get(key);
        if (!label)
            return;
        this._floats.delete(key);
        label.remove_all_transitions();
        if (instant || !this._animationsOn() || !label.mapped) {
            label.destroy();
            return;
        }
        label.ease({
            opacity: 0,
            duration: 100,
            mode: EASE_IN_QUAD,
            onComplete: () => label.destroy(),
        });
    }

    _floatClear() {
        for (const key of [...(this._floats?.keys() ?? [])])
            this._floatHide(key, true);
    }

    // Shows `text` (a string, or a function returning one) under `actor` after a short hover.
    _attachTooltip(actor, text) {
        const key = `tip:${++this._floatSeq}`;
        let timer = 0;

        const hide = () => {
            if (timer) {
                GLib.source_remove(timer);
                timer = 0;
            }
            this._floatHide(key);
        };

        actor.connect('notify::hover', () => {
            if (!actor.hover) {
                hide();
                return;
            }
            if (timer)
                return;
            timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, TOOLTIP_DELAY_MS, () => {
                timer = 0;
                if (!actor.hover || !actor.mapped)
                    return GLib.SOURCE_REMOVE;
                const [x, y] = actor.get_transformed_position();
                const [w, h] = actor.get_transformed_size();
                this._floatShow(key, typeof text === 'function' ? text() : text, x + w / 2, y + h, true);
                return GLib.SOURCE_REMOVE;
            });
        });
        actor.connect('button-press-event', () => {
            hide();
            return false;
        });
        actor.connect('destroy', () => {
            if (timer) {
                GLib.source_remove(timer);
                timer = 0;
            }
            this._floatHide(key, true);
        });
        return actor;
    }
}
