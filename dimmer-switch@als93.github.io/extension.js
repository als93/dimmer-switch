// SPDX-License-Identifier: GPL-3.0-or-later
//
// Dimmer Switch: Monitorian-style per-monitor brightness for GNOME 51.
//
// GNOME 51's BrightnessManager drives the Quick Settings brightness slider,
// its per-monitor menu, the brightness OSD and the brightness keys, but only
// for monitors mutter has a backlight for: in practice just a laptop panel.
// This extension gives it a backlight for every external monitor as well:
//
//  - DDC/CI through ddcutil when the monitor answers, so its real backlight
//    changes;
//  - otherwise a black overlay on that monitor (software dimming).
//
// Monitors without DDC/CI are probed again when Quick Settings opens, so
// switching DDC/CI on in a monitor's own menu takes effect without a re-login.

import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Extension, InjectionManager} from 'resource:///org/gnome/shell/extensions/extension.js';

import {Ddcutil, DdcDisplay, detectDisplays, isCancelled} from './ddc.js';

const SOFTWARE_MAX_DIM = 0.85; // overlay opacity at 0 % brightness
const HOTPLUG_SETTLE_MS = 2000; // DDC/CI is often not ready right after a hotplug
const REFRESH_INTERVAL_US = 10 * GLib.USEC_PER_SEC;

function logError(error, message) {
    if (!isCancelled(error))
        console.warn(`Dimmer Switch: ${message}: ${error.message}`);
}

// ddcutil's "MFG:model:serial" for a monitor, to match its `Monitor:` line
function edidId(monitor) {
    return [monitor.get_vendor(), monitor.get_product(), monitor.get_serial()]
        .map(s => s ?? '').join(':');
}

// Stands in for a Meta.Backlight. BrightnessManager reads brightness,
// brightnessMin and brightnessMax, sets brightness, and watches
// notify::brightness for changes it didn't make itself.
const ExternalBacklight = GObject.registerClass({
    Properties: {
        'brightness': GObject.ParamSpec.int(
            'brightness', null, null,
            GObject.ParamFlags.READWRITE,
            0, GLib.MAXINT32, 0),
    },
}, class ExternalBacklight extends GObject.Object {
    constructor(value, max, apply) {
        super();

        this._value = value;
        this._max = max;
        this._apply = apply;
    }

    get brightnessMin() {
        return 0;
    }

    get brightnessMax() {
        return this._max;
    }

    get brightness() {
        return this._value;
    }

    set brightness(value) {
        value = Math.clamp(Math.round(value), 0, this._max);
        if (value === this._value)
            return;

        this._value = value;
        this._apply(value);
    }

    // The monitor reports a value we didn't set (its own buttons were used)
    update(value) {
        if (value === this._value)
            return;

        this._value = value;
        this.notify('brightness');
    }
});

// Software dimming: a black actor over one monitor. It never gets input,
// as the group holding it is hidden from picking.
class DimOverlay {
    constructor(group) {
        this._actor = new St.Widget({
            style: 'background-color: black;',
            visible: false,
        });
        group.add_child(this._actor);
    }

    get visible() {
        return this._actor.visible;
    }

    setGeometry({x, y, width, height}) {
        this._actor.set_position(x, y);
        this._actor.set_size(width, height);
    }

    setBrightness(fraction) {
        const opacity = Math.round((1 - fraction) * SOFTWARE_MAX_DIM * 255);
        this._actor.set({opacity, visible: opacity > 0});
    }

    destroy() {
        this._actor.destroy();
    }
}

// An external monitor, and the backlight BrightnessManager gets for it
class Output {
    constructor({connector, bus, ddc = null, value = 100, max = 100, overlayGroup, onDimmed}) {
        this.connector = connector;
        this.bus = bus; // I2C bus, or null when ddcutil doesn't know the monitor
        this.ddc = ddc;
        this.overlay = ddc ? null : new DimOverlay(overlayGroup);
        this.backlight = new ExternalBacklight(value, max, v => {
            if (this._destroyed)
                return;

            if (this.ddc) {
                this.ddc.write(v);
            } else {
                this.overlay.setBrightness(v / max);
                onDimmed();
            }
        });
    }

    destroy() {
        this._destroyed = true;
        this.overlay?.destroy();
    }
}

export default class MonitorBrightnessExtension extends Extension {
    enable() {
        this._ddcutil = new Ddcutil();
        this._outputs = new Map(); // connector → Output
        this._scanning = false;
        this._rescanPending = false;
        this._lastRefresh = 0;
        this._unredirectDisabled = false;

        this._overlayGroup = new St.Widget({name: 'dimmer-switch-overlays'});
        Shell.util_set_hidden_from_pick(this._overlayGroup, true);
        global.stage.add_child(this._overlayGroup);
        // stay above everything, including what's added to the stage later
        global.stage.connectObject('child-added', () => this._raiseOverlays(), this);

        const getBacklight = Meta.Monitor.prototype.get_backlight;
        this._hasMutterBacklight = monitor => getBacklight.call(monitor) !== null;

        const outputs = this._outputs;
        this._injections = new InjectionManager();
        this._injections.overrideMethod(Meta.Monitor.prototype, 'get_backlight',
            originalMethod => function () {
                return originalMethod.call(this) ??
                    outputs.get(this.get_connector())?.backlight ?? null;
            });

        global.backend.get_monitor_manager().connectObject('monitors-changed',
            () => this._queueScan(HOTPLUG_SETTLE_MS), this);
        Main.layoutManager.connectObject('monitors-changed',
            () => this._updateOverlayGeometry(), this);
        Main.panel.statusArea.quickSettings.menu.connectObject('open-state-changed',
            (_menu, isOpen) => {
                if (isOpen)
                    this._refresh().catch(e => logError(e, 'Refreshing monitors failed'));
            }, this);

        this._queueScan(0);
    }

    disable() {
        if (this._scanId) {
            GLib.source_remove(this._scanId);
            this._scanId = 0;
        }
        global.stage.disconnectObject(this);
        global.backend.get_monitor_manager().disconnectObject(this);
        Main.layoutManager.disconnectObject(this);
        Main.panel.statusArea.quickSettings.menu.disconnectObject(this);

        this._ddcutil.destroy();
        this._ddcutil = null;

        // BrightnessManager drops the external monitors before their
        // backlights go away
        this._injections.clear();
        this._injections = null;
        Main.brightnessManager._monitorsChanged();

        this._outputs.forEach(output => output.destroy());
        this._outputs = null;

        if (this._unredirectDisabled)
            global.compositor.enable_unredirect();
        this._overlayGroup.destroy();
        this._overlayGroup = null;
    }

    _queueScan(delayMs) {
        if (this._scanId)
            GLib.source_remove(this._scanId);

        this._scanId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delayMs, () => {
            this._scanId = 0;
            this._scan().catch(e => logError(e, 'Scanning monitors failed'));
            return GLib.SOURCE_REMOVE;
        });
    }

    async _scan() {
        if (this._scanning) {
            this._rescanPending = true;
            return;
        }

        this._scanning = true;
        try {
            do {
                this._rescanPending = false;
                // eslint-disable-next-line no-await-in-loop
                await this._scanOnce();
            } while (this._rescanPending && this._ddcutil);
        } finally {
            this._scanning = false;
        }
    }

    async _scanOnce() {
        const ddcutil = this._ddcutil;
        let displays = [];
        try {
            displays = await detectDisplays(ddcutil);
        } catch (e) {
            logError(e, 'ddcutil detect failed, falling back to software dimming');
        }
        if (ddcutil !== this._ddcutil)
            return;

        const monitors = this._externalMonitors();
        let changed = false;

        for (const [connector, output] of this._outputs) {
            if (!monitors.some(m => m.get_connector() === connector)) {
                output.destroy();
                this._outputs.delete(connector);
                changed = true;
            }
        }

        for (const monitor of monitors) {
            const connector = monitor.get_connector();
            const display = displays.find(d => d.connector === connector) ??
                displays.find(d => d.edid !== null && d.edid === edidId(monitor));
            const bus = display?.bus ?? null;
            const current = this._outputs.get(connector);

            // Keep what's there unless the bus changed or DDC/CI started
            // working: a monitor that is just waking up can fail DDC/CI once,
            // and that shouldn't flip it to software dimming.
            if (current && current.bus === bus && (current.ddc || !display?.valid))
                continue;

            // eslint-disable-next-line no-await-in-loop
            const output = await this._createOutput(ddcutil, connector, bus,
                display?.valid ?? false);
            if (ddcutil !== this._ddcutil) {
                output.destroy();
                return;
            }
            this._outputs.get(connector)?.destroy();
            this._outputs.set(connector, output);
            changed = true;
        }

        if (changed)
            this._publish();
    }

    async _createOutput(ddcutil, connector, bus, hasDdc) {
        if (hasDdc) {
            const ddc = new DdcDisplay(ddcutil, bus);
            const state = await ddc.read().catch(e => {
                logError(e, `Reading brightness on i2c-${bus} failed`);
                return null;
            });
            if (state) {
                return this._newOutput({connector, bus, ddc,
                    value: state.value, max: state.max});
            }
        }
        return this._newOutput({connector, bus});
    }

    _newOutput(params) {
        const {connector, bus, ddc} = params;
        console.log(`Dimmer Switch: ${connector}: ${ddc
            ? `DDC/CI on i2c-${bus}`
            : `software dimming (${bus === null ? 'not found by ddcutil' : `no DDC/CI on i2c-${bus}`})`}`);

        return new Output({
            ...params,
            overlayGroup: this._overlayGroup,
            onDimmed: () => this._syncUnredirect(),
        });
    }

    // Runs when Quick Settings opens, at most every REFRESH_INTERVAL_US
    async _refresh() {
        const now = GLib.get_monotonic_time();
        if (this._scanning || now - this._lastRefresh < REFRESH_INTERVAL_US)
            return;
        this._lastRefresh = now;

        const ddcutil = this._ddcutil;
        let changed = false;

        for (const output of [...this._outputs.values()]) {
            if (output.ddc) {
                // pick up changes made with the monitor's own buttons
                // eslint-disable-next-line no-await-in-loop
                const state = await output.ddc.read().catch(() => null);
                if (ddcutil !== this._ddcutil)
                    return;
                if (state && !state.stale)
                    output.backlight.update(state.value);
            } else if (output.bus !== null) {
                // DDC/CI may have been switched on in the monitor's menu
                const ddc = new DdcDisplay(ddcutil, output.bus);
                // eslint-disable-next-line no-await-in-loop
                const state = await ddc.read({probe: true}).catch(() => null);
                if (ddcutil !== this._ddcutil)
                    return;
                if (state && this._outputs.get(output.connector) === output) {
                    output.destroy();
                    this._outputs.set(output.connector, this._newOutput({
                        connector: output.connector, bus: output.bus, ddc,
                        value: state.value, max: state.max,
                    }));
                    changed = true;
                }
            }
        }

        if (changed)
            this._publish();
    }

    // Monitors that are on and that mutter has no backlight for
    _externalMonitors() {
        return global.backend.get_monitor_manager().get_logical_monitors()
            .flatMap(lm => lm.get_monitors())
            .filter(m => m.is_active() && !this._hasMutterBacklight(m));
    }

    // Hands the outputs to BrightnessManager, which rebuilds its scales
    // (restoring each monitor's saved brightness) and the Quick Settings menu
    _publish() {
        this._updateOverlayGeometry();
        Main.brightnessManager._monitorsChanged();
        this._syncUnredirect();
    }

    _updateOverlayGeometry() {
        const logicalMonitors = global.backend.get_monitor_manager().get_logical_monitors();
        for (const output of this._outputs.values()) {
            const logicalMonitor = logicalMonitors.find(lm =>
                lm.get_monitors().some(m => m.get_connector() === output.connector));
            const geometry = logicalMonitor &&
                Main.layoutManager.monitors[logicalMonitor.get_number()];
            if (geometry)
                output.overlay?.setGeometry(geometry);
        }
    }

    _raiseOverlays() {
        if (global.stage.get_last_child() !== this._overlayGroup)
            global.stage.set_child_above_sibling(this._overlayGroup, null);
    }

    // A fullscreen window (a game, say) skips compositing unless told not
    // to, and then the overlay on its monitor wouldn't be drawn
    _syncUnredirect() {
        const dimming = [...this._outputs.values()].some(o => o.overlay?.visible);
        if (dimming === this._unredirectDisabled)
            return;

        this._unredirectDisabled = dimming;
        if (dimming)
            global.compositor.disable_unredirect();
        else
            global.compositor.enable_unredirect();
    }
}
