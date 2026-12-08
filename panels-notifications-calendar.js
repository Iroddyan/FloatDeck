// One UI panel manager methods grouped by concern; state stays on OneUIPanelManager.
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import NM from 'gi://NM';
import Pango from 'gi://Pango';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as SystemActions from 'resource:///org/gnome/shell/misc/systemActions.js';
import * as Volume from 'resource:///org/gnome/shell/ui/status/volume.js';
import {DBusEventSource} from 'resource:///org/gnome/shell/ui/calendar.js';
import {EASE_OUT_EXPO, EASE_OUT_CUBIC, EASE_IN_QUAD, EASE_OUT_QUAD, MONTH_NAMES, PORTRAIT_TRANSFORM, PROTON_INTERFACE, ORIENTATIONS, DNS_AUTO_ICON, DNS_PROVIDER_ICON, DNS_PROVIDERS, sameSet, pickV4, formatNotifTime, hslaToRgba, classifyDns, formatRefresh, describeDisplays, buildMonitorsRequest} from './panels-shared.js';

export class NotificationsCalendarMixin {
    _buildNotificationsPanel() {
        const panel = new St.BoxLayout({
            style_class: 'oneui-panel oneui-notif-panel',
            orientation: Clutter.Orientation.VERTICAL,
        });
        panel.add_child(this._buildHeaderRow('notifications'));

        const scroll = new St.ScrollView({
            style_class: 'oneui-notif-scroll',
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            x_expand: true,
        });
        const list = new St.BoxLayout({
            style_class: 'oneui-notif-list',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });

        const sources = Main.messageTray.getSources?.() ?? [];
        let count = 0;
        const groups = [];
        for (const source of sources) {
            const notifications = [...(source.notifications ?? [])];
            if (notifications.length === 0)
                continue;
            count += notifications.length;

            // Latest notification is shown directly on the main card
            const lead = notifications[notifications.length - 1];
            const rest = notifications.slice(0, -1).reverse();
            const hasMore = rest.length > 0;

            let hash = 0;
            const appName = source.title || 'Notifications';
            for (const char of appName)
                hash = (hash * 31 + char.codePointAt(0)) | 0;
            const hue = Math.abs(hash) % 360;
            const groupKey = `${appName}`;
            const expanded = hasMore && this._expandedNotifGroups.has(groupKey);

            const group = new St.BoxLayout({
                style_class: 'oneui-notif-group',
                orientation: Clutter.Orientation.VERTICAL,
            });
            groups.push(group);

            const gicon = source.icon
                ?? source.getIcon?.()
                ?? source.app?.get_icon?.()
                ?? lead?.gicon
                ?? null;
            const iconProps = {
                icon_size: 18,
                style_class: 'oneui-notif-icon',
            };
            if (gicon) {
                iconProps.gicon = gicon;
                iconProps.fallback_icon_name = 'preferences-system-notifications-symbolic';
            } else {
                iconProps.icon_name = source.iconName
                    || lead?.iconName
                    || 'preferences-system-notifications-symbolic';
            }

            const iconBadge = new St.Bin({
                style_class: 'oneui-notif-badge',
                style: `background-color: ${hslaToRgba(hue, 72, 48, 0.96)};`,
                child: new St.Icon(iconProps),
                y_align: Clutter.ActorAlign.CENTER,
            });

            const textCol = new St.BoxLayout({
                orientation: Clutter.Orientation.VERTICAL,
                x_expand: true,
                y_align: Clutter.ActorAlign.CENTER,
                style_class: 'oneui-notif-text-col',
            });

            const leadTitle = lead.title || appName;
            const metaLine = new St.BoxLayout({style_class: 'oneui-notif-meta-row'});
            const titleLbl = new St.Label({
                style_class: 'oneui-notif-card-title',
                text: leadTitle,
                y_align: Clutter.ActorAlign.CENTER,
            });
            titleLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            metaLine.add_child(titleLbl);

            if (lead.title && appName && lead.title !== appName) {
                const appTag = new St.Label({
                    style_class: 'oneui-notif-app-tag',
                    text: appName,
                    y_align: Clutter.ActorAlign.CENTER,
                });
                appTag.clutter_text.ellipsize = Pango.EllipsizeMode.END;
                metaLine.add_child(appTag);
            }

            const timeText = formatNotifTime(lead.datetime);
            if (timeText) {
                metaLine.add_child(new St.Label({
                    style_class: 'oneui-notif-time',
                    text: timeText,
                    y_align: Clutter.ActorAlign.CENTER,
                }));
            }
            textCol.add_child(metaLine);

            if (lead.body) {
                const bodyLbl = new St.Label({
                    style_class: 'oneui-notif-card-body',
                    text: lead.body,
                });
                bodyLbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
                textCol.add_child(bodyLbl);
            }

            const cardInner = new St.BoxLayout({
                style_class: 'oneui-notif-card-inner',
                x_expand: true,
            });
            cardInner.add_child(iconBadge);
            cardInner.add_child(textCol);

            const mainBtn = new St.Button({
                style_class: 'oneui-notif-card-main',
                child: cardInner,
                x_expand: true,
            });

            const rightControls = new St.BoxLayout({
                style_class: 'oneui-notif-right-controls',
                y_align: Clutter.ActorAlign.CENTER,
            });

            if (hasMore) {
                const countBubble = new St.Bin({
                    style_class: 'oneui-notif-count-bubble',
                    y_align: Clutter.ActorAlign.CENTER,
                    child: new St.Label({
                        style_class: 'oneui-notif-count-text',
                        text: String(notifications.length),
                        x_align: Clutter.ActorAlign.CENTER,
                        y_align: Clutter.ActorAlign.CENTER,
                    }),
                });
                rightControls.add_child(countBubble);
            }

            const chevron = new St.Icon({
                icon_name: 'pan-down-symbolic',
                icon_size: 14,
                style_class: 'oneui-notif-chevron',
                y_align: Clutter.ActorAlign.CENTER,
            });
            chevron.set_pivot_point(0.5, 0.5);
            chevron.rotation_angle_z = expanded ? 180 : 0;

            const chevronBtn = new St.Button({
                style_class: 'oneui-notif-chevron-btn',
                child: chevron,
                y_align: Clutter.ActorAlign.CENTER,
            });
            rightControls.add_child(chevronBtn);

            const dismissGroupBtn = new St.Button({
                style_class: 'oneui-notif-dismiss',
                child: new St.Icon({icon_name: 'window-close-symbolic', icon_size: 13}),
                y_align: Clutter.ActorAlign.CENTER,
            });
            let dismissingGroup = false;
            dismissGroupBtn.connect('clicked', () => {
                if (dismissingGroup)
                    return;
                dismissingGroup = true;
                this._expandedNotifGroups.delete(groupKey);
                group.remove_all_transitions();
                group.ease({
                    opacity: 0,
                    translation_x: 32,
                    duration: 160,
                    mode: EASE_IN_QUAD,
                    onComplete: () => {
                        try {
                            if (hasMore)
                                source.destroy();
                            else
                                lead.destroy();
                        } catch (e) {
                            for (const n of notifications)
                                n.destroy?.();
                        }
                        this.open('notifications');
                    },
                });
            });
            rightControls.add_child(dismissGroupBtn);

            const card = new St.BoxLayout({
                style_class: 'oneui-notif-card',
                x_expand: true,
            });
            card.add_child(mainBtn);
            card.add_child(rightControls);

            const items = new St.BoxLayout({
                style_class: 'oneui-notif-items',
                orientation: Clutter.Orientation.VERTICAL,
                visible: expanded,
            });

            let isExpanded = expanded;
            const toggleExpand = () => {
                if (!hasMore) {
                    this.close(true);
                    try {
                        lead.activate();
                    } catch (e) {
                        // Already gone.
                    }
                    return;
                }
                isExpanded = !isExpanded;
                if (isExpanded)
                    this._expandedNotifGroups.add(groupKey);
                else
                    this._expandedNotifGroups.delete(groupKey);
                chevron.remove_all_transitions();
                chevron.ease({
                    rotation_angle_z: isExpanded ? 180 : 0,
                    duration: 200,
                    mode: EASE_OUT_CUBIC,
                });
                items.remove_all_transitions();
                if (isExpanded) {
                    items.set({visible: true, opacity: 0, translation_y: -8});
                    items.ease({opacity: 255, translation_y: 0, duration: 200, mode: EASE_OUT_CUBIC});
                } else {
                    items.ease({
                        opacity: 0,
                        translation_y: -8,
                        duration: 140,
                        mode: EASE_IN_QUAD,
                        onComplete: () => {
                            if (!isExpanded) {
                                items.visible = false;
                                items.set({opacity: 255, translation_y: 0});
                            }
                        },
                    });
                }
            };

            mainBtn.connect('clicked', toggleExpand);
            chevronBtn.connect('clicked', () => {
                if (hasMore) {
                    toggleExpand();
                } else {
                    this.close(true);
                    try {
                        lead.activate();
                    } catch (e) {
                        // Already gone.
                    }
                }
            });
            group.add_child(card);

            for (const notif of rest) {
                const item = new St.BoxLayout({
                    style_class: 'oneui-notif-item',
                    orientation: Clutter.Orientation.VERTICAL,
                });
                const topRow = new St.BoxLayout({x_expand: true});
                const text = new St.BoxLayout({
                    orientation: Clutter.Orientation.VERTICAL,
                    x_expand: true,
                });
                const titleRow = new St.BoxLayout({style_class: 'oneui-notif-meta-row', x_expand: true});
                const title = new St.Label({
                    style_class: 'oneui-notif-card-title',
                    text: notif.title || appName,
                });
                title.clutter_text.ellipsize = Pango.EllipsizeMode.END;
                titleRow.add_child(title);

                const subTime = formatNotifTime(notif.datetime);
                if (subTime) {
                    titleRow.add_child(new St.Label({
                        style_class: 'oneui-notif-time',
                        text: subTime,
                        y_align: Clutter.ActorAlign.CENTER,
                    }));
                }
                text.add_child(titleRow);

                if (notif.body) {
                    const body = new St.Label({
                        style_class: 'oneui-notif-card-body',
                        text: notif.body,
                    });
                    body.clutter_text.line_wrap = true;
                    body.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
                    body.clutter_text.ellipsize = Pango.EllipsizeMode.END;
                    text.add_child(body);
                }

                const openBtn = new St.Button({
                    style_class: 'oneui-notif-item-open',
                    child: text,
                    x_expand: true,
                });
                openBtn.connect('clicked', () => {
                    this.close(true);
                    try {
                        notif.activate();
                    } catch (e) {
                        // Already gone.
                    }
                });

                const dismissBtn = new St.Button({
                    style_class: 'oneui-notif-dismiss',
                    child: new St.Icon({icon_name: 'window-close-symbolic', icon_size: 13}),
                    y_align: Clutter.ActorAlign.START,
                });
                let dismissing = false;
                dismissBtn.connect('clicked', () => {
                    if (dismissing)
                        return;
                    dismissing = true;
                    item.remove_all_transitions();
                    item.ease({
                        opacity: 0,
                        translation_x: 28,
                        duration: 150,
                        mode: EASE_IN_QUAD,
                        onComplete: () => {
                            notif.destroy();
                            this.open('notifications');
                        },
                    });
                });
                topRow.add_child(openBtn);
                topRow.add_child(dismissBtn);
                item.add_child(topRow);
                items.add_child(item);
            }
            if (hasMore)
                group.add_child(items);
            list.add_child(group);
        }

        if (count === 0) {
            const empty = new St.BoxLayout({
                style_class: 'oneui-notif-empty',
                orientation: Clutter.Orientation.VERTICAL,
                x_expand: true,
            });
            empty.add_child(new St.Bin({
                style_class: 'oneui-empty-icon-wrap',
                child: new St.Icon({
                    icon_name: 'notifications-symbolic',
                    icon_size: 22,
                    style_class: 'oneui-bar-icon',
                }),
                x_align: Clutter.ActorAlign.CENTER,
            }));
            empty.add_child(new St.Label({
                style_class: 'oneui-empty-title',
                text: 'No notifications',
                x_align: Clutter.ActorAlign.CENTER,
            }));
            empty.add_child(new St.Label({
                style_class: 'oneui-empty-sub',
                text: 'New alerts and system messages will stack here.',
                x_align: Clutter.ActorAlign.CENTER,
            }));
            list.add_child(empty);
        }

        scroll.add_child(list);
        panel.add_child(scroll);
        panel._staggerTargets = groups;

        const footer = new St.BoxLayout({style_class: 'oneui-notif-footer'});
        const settingsBtn = new St.Button({
            style_class: 'oneui-footer-pill',
            label: 'Notification settings',
        });
        settingsBtn.connect('clicked', () => this._openSettings('notifications'));
        const clearBtn = new St.Button({
            style_class: 'oneui-footer-pill',
            label: 'Clear',
            reactive: count > 0,
            opacity: count > 0 ? 255 : 100,
        });
        clearBtn.connect('clicked', () => {
            if (count === 0)
                return;
            this._expandedNotifGroups.clear();
            let pending = groups.length;
            if (pending === 0) {
                for (const src of Main.messageTray.getSources?.() ?? [])
                    src.destroy();
                this.open('notifications');
                return;
            }
            groups.forEach((g, idx) => {
                g.remove_all_transitions();
                g.ease({
                    opacity: 0,
                    translation_x: 32,
                    duration: 150,
                    delay: idx * 25,
                    mode: EASE_IN_QUAD,
                    onComplete: () => {
                        pending -= 1;
                        if (pending === 0) {
                            for (const src of Main.messageTray.getSources?.() ?? [])
                                src.destroy();
                            this.open('notifications');
                        }
                    },
                });
            });
        });
        footer.add_child(settingsBtn);
        footer.add_child(new St.Widget({x_expand: true}));
        footer.add_child(clearBtn);
        panel.add_child(footer);

        return panel;
    }

    // ---- Calendar popup ----------------------------------------------------------

    _buildCalendarPanel() {
        const panel = new St.BoxLayout({
            style_class: 'oneui-panel oneui-calendar-panel',
            orientation: Clutter.Orientation.VERTICAL,
        });

        const baseNow = GLib.DateTime.new_now_local();
        const viewDate = baseNow.add_months(this._calMonthOffset);
        const viewYear = viewDate.get_year();
        const viewMonth = viewDate.get_month();

        const nav = new St.BoxLayout({style_class: 'oneui-cal-nav'});
        const prevBtn = new St.Button({
            style_class: 'oneui-cal-nav-btn',
            child: new St.Icon({icon_name: 'go-previous-symbolic', icon_size: 16}),
        });
        prevBtn.connect('clicked', () => {
            this._calMonthOffset -= 1;
            this._calSelectedDay = null;
            this._pendingTransition = 'back';
            this.open('calendar');
        });
        const titleLbl = new St.Label({
            style_class: 'oneui-cal-title',
            text: `${MONTH_NAMES[viewMonth - 1]} ${viewYear}`,
            x_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const nextBtn = new St.Button({
            style_class: 'oneui-cal-nav-btn',
            child: new St.Icon({icon_name: 'go-next-symbolic', icon_size: 16}),
        });
        nextBtn.connect('clicked', () => {
            this._calMonthOffset += 1;
            this._calSelectedDay = null;
            this._pendingTransition = 'forward';
            this.open('calendar');
        });
        nav.add_child(prevBtn);
        nav.add_child(titleLbl);
        nav.add_child(nextBtn);
        panel.add_child(nav);

        const weekdays = new St.BoxLayout({style_class: 'oneui-cal-weekdays'});
        for (const wd of ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT']) {
            weekdays.add_child(new St.Bin({
                style_class: 'oneui-cal-cell',
                child: new St.Label({
                    style_class: 'oneui-cal-weekday',
                    text: wd,
                    x_align: Clutter.ActorAlign.CENTER,
                    y_align: Clutter.ActorAlign.CENTER,
                }),
            }));
        }
        panel.add_child(weekdays);

        const isCurrentMonth = this._calMonthOffset === 0;
        const todayNum = baseNow.get_day_of_month();
        const first = GLib.DateTime.new_local(viewYear, viewMonth, 1, 0, 0, 0);
        const startOffset = first.get_day_of_week() % 7;
        const daysInMonth = GLib.Date.get_days_in_month(viewMonth, viewYear);
        const prevDate = first.add_months(-1);
        const daysInPrev = GLib.Date.get_days_in_month(prevDate.get_month(), prevDate.get_year());
        const rangeStart = new Date(viewYear, viewMonth - 1, 1 - startOffset);
        const rangeEnd = new Date(rangeStart);
        rangeEnd.setDate(rangeEnd.getDate() + 42);
        this._eventSource?.requestRange(rangeStart, rangeEnd);

        for (let w = 0; w < 6; w++) {
            const row = new St.BoxLayout({style_class: 'oneui-cal-row'});
            for (let d = 0; d < 7; d++) {
                const idx = w * 7 + d - startOffset + 1;
                let text = '';
                let muted = false;
                if (idx < 1) {
                    text = String(daysInPrev + idx);
                    muted = true;
                } else if (idx > daysInMonth) {
                    text = String(idx - daysInMonth);
                    muted = true;
                } else {
                    text = String(idx);
                }

                const isToday = !muted && isCurrentMonth && idx === todayNum;
                const isSelected = !muted && this._calSelectedDay === idx;
                const eventDay = muted ? null : new Date(viewYear, viewMonth - 1, idx);
                const hasEvents = Boolean(eventDay && this._eventSource?.hasEvents(eventDay));
                const dayContent = new St.BoxLayout({
                    orientation: Clutter.Orientation.VERTICAL,
                    style_class: 'oneui-cal-day-content',
                    x_align: Clutter.ActorAlign.CENTER,
                    y_align: Clutter.ActorAlign.CENTER,
                });
                dayContent.add_child(new St.Label({
                    style_class: 'oneui-cal-day-lbl',
                    text,
                    x_align: Clutter.ActorAlign.CENTER,
                    y_align: Clutter.ActorAlign.CENTER,
                }));
                dayContent.add_child(new St.Widget({
                    style_class: 'oneui-cal-event-dot',
                    visible: hasEvents,
                }));

                const cellBtn = new St.Button({
                    style_class: isToday
                        ? 'oneui-cal-cell oneui-cal-today'
                        : isSelected
                            ? 'oneui-cal-cell oneui-cal-selected'
                            : muted
                                ? 'oneui-cal-cell oneui-cal-muted'
                                : 'oneui-cal-cell',
                    child: dayContent,
                });
                cellBtn.connect('clicked', () => {
                    if (!muted) {
                        this._calSelectedDay = idx;
                        this.open('calendar');
                    }
                });
                row.add_child(cellBtn);
            }
            panel.add_child(row);
        }

        const footer = new St.BoxLayout({style_class: 'oneui-cal-footer'});
        const selectedDate = this._calSelectedDay
            ? new Date(viewYear, viewMonth - 1, this._calSelectedDay)
            : isCurrentMonth
                ? new Date(baseNow.get_year(), baseNow.get_month() - 1, baseNow.get_day_of_month())
                : new Date(viewYear, viewMonth - 1, 1);
        const nextSelectedDate = new Date(selectedDate);
        nextSelectedDate.setDate(nextSelectedDate.getDate() + 1);
        const eventCount = this._eventSource?.getEvents(selectedDate, nextSelectedDate).length ?? 0;
        footer.add_child(new St.Label({
            style_class: 'oneui-tile-sub',
            text: `${selectedDate.toLocaleDateString(undefined, {weekday: 'short', month: 'short', day: 'numeric', year: 'numeric'})} · ${eventCount} ${eventCount === 1 ? 'event' : 'events'}`,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        if (this._calMonthOffset !== 0) {
            const todayBtn = new St.Button({
                style_class: 'oneui-footer-pill',
                label: 'Today',
            });
            todayBtn.connect('clicked', () => {
                this._calMonthOffset = 0;
                this._calSelectedDay = todayNum;
                this._pendingTransition = 'fade';
                this.open('calendar');
            });
            footer.add_child(todayBtn);
        }
        panel.add_child(footer);

        return panel;
    }
}
