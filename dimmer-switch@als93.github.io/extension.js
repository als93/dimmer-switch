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

import {Ddcutil, DdcDisplay, detectDisplays, isCancelled, matchDisplays} from './ddc.js';

const SOFTWARE_MAX_DIM = 0.85; // overlay opacity at 0 % brightness
const HOTPLUG_SETTLE_MS = 2000; // DDC/CI is often not ready right after a hotplug
const REFRESH_INTERVAL_US = 10 * GLib.USEC_PER_SEC;
// rescans for a monitor that had DDC/CI and doesn't answer yet, before
// giving up and dimming it in software
const DDC_RETRY_MS = [3000, 6000, 12000, 24000];

// What the extension knew when it was last disabled, as plain data. GNOME
// disables and re-enables every extension enabled after one that is switched
// off; this lets a re-enable restore the monitors at once, instead of leaving
// software-dimmed ones at full brightness for a whole `ddcutil detect`.
const lastSeen = {
    outputs: new Map(), // connector → {key, bus, kind, value, max}
    ddcCapable: new Set(), // keys of monitors that have answered DDC/CI
};

function logError(error, message) {
    if (!isCancelled(error))
        console.warn(`Dimmer Switch: ${message}: ${error.message}`);
}

// ddcutil's "MFG:model:serial" for a monitor, to match its `Monitor:` line
function edidId(monitor) {
    return [monitor.get_vendor(), monitor.get_product(), monitor.get_serial()]
        .map(s => s ?? '').join(':');
}

// Recognises a monitor again after it was unplugged or went to sleep
function monitorKey(monitor) {
    return `${monitor.get_connector()} ${edidId(monitor)}`;
}

// BrightnessManager's own monitors-changed handler, which rebuilds its scales
// from Meta.Monitor.get_backlight(). It's private, and renamed after GNOME 51.
function rebuildBrightnessManager() {
    const manager = Main.brightnessManager;
    const rebuild = manager._monitorsChanged ?? manager._onMonitorsChanged;
    if (rebuild)
        rebuild.call(manager);
    else
        console.warn('Dimmer Switch: no BrightnessManager monitors-changed handler to call');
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
        this._opacity = 0;
        this._placed = false;
        group.add_child(this._actor);
    }

    get visible() {
        return this._actor.visible;
    }

    // null when the overlay must not be drawn: its monitor is gone, or
    // another overlay already covers it
    setGeometry(geometry) {
        this._placed = !!geometry;
        if (geometry) {
            this._actor.set_position(geometry.x, geometry.y);
            this._actor.set_size(geometry.width, geometry.height);
        }
        this._sync();
    }

    setBrightness(fraction) {
        this._opacity = Math.round((1 - fraction) * SOFTWARE_MAX_DIM * 255);
        this._sync();
    }

    _sync() {
        this._actor.set({
            opacity: this._opacity,
            visible: this._placed && this._opacity > 0,
        });
    }

    destroy() {
        this._actor?.destroy();
        this._actor = null;
    }
}

// An external monitor, and the backlight BrightnessManager gets for it
class Output {
    constructor({connector, key, bus, ddc = null, pending = false, value = 100, max = 100,
        overlayGroup, onDimmed}) {
        this.connector = connector;
        this.key = key; // connector and EDID, to recognise the monitor again
        this.bus = bus; // I2C bus, or null when ddcutil doesn't know the monitor
        this.ddc = ddc;
        // Known to have DDC/CI but not answering yet: brightness changes are
        // only kept until it does, as an overlay would dim it on top of its
        // own backlight
        this.pending = pending;
        this.overlay = ddc || pending ? null : new DimOverlay(overlayGroup);
        this._destroyed = false;
        this.backlight = new ExternalBacklight(value, max, v => {
            if (this._destroyed)
                return;

            if (this.ddc) {
                this.ddc.write(v);
            } else if (this.overlay) {
                this.overlay.setBrightness(v / max);
                onDimmed();
            }
        });
    }

    destroy() {
        this._destroyed = true;
        this.overlay?.destroy();
        this.overlay = null;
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
        this._detectFailed = false;
        this._ddcCapable = lastSeen.ddcCapable;
        this._ddcAttempts = new Map(); // key → rescans waiting for DDC/CI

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

        global.backend.get_monitor_manager().connectObject('monitors-changed', () => {
            // right away, so no overlay is left over where a monitor was
            this._dropVanished();
            this._queueScan(HOTPLUG_SETTLE_MS);
        }, this);
        Main.layoutManager.connectObject('monitors-changed',
            () => this._updateOverlayGeometry(), this);
        Main.panel.statusArea.quickSettings.menu.connectObject('open-state-changed',
            (_menu, isOpen) => {
                if (isOpen)
                    this._refresh().catch(e => logError(e, 'Refreshing monitors failed'));
            }, this);

        this._restore();
        this._queueScan(0);
    }

    // The session mode includes unlock-dialog so that the screen lock doesn't
    // disable the extension: software-dimmed monitors would jump to full
    // brightness while locked, and DDC/CI ones would lose their sliders and
    // brightness keys until unlocked.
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
        rebuildBrightnessManager();

        lastSeen.outputs.clear();
        for (const output of this._outputs.values()) {
            lastSeen.outputs.set(output.connector, {
                key: output.key,
                bus: output.bus,
                kind: output.ddc ? 'ddc' : output.pending ? 'pending' : 'software',
                value: output.backlight.brightness,
                max: output.backlight.brightnessMax,
            });
        }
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
        let displays = null;
        try {
            displays = await detectDisplays(ddcutil);
        } catch (e) {
            logError(e, 'ddcutil detect failed');
        }
        if (ddcutil !== this._ddcutil)
            return;
        this._detectFailed = displays === null;

        const monitors = this._externalMonitors();
        let changed = this._dropVanished();

        const matches = matchDisplays(
            monitors.map(m => ({connector: m.get_connector(), edid: edidId(m)})),
            displays ?? []);
        let retryMs = Infinity;

        for (const monitor of monitors) {
            const connector = monitor.get_connector();
            const key = monitorKey(monitor);
            const display = matches.get(connector);
            const bus = display?.bus ?? null;
            const current = this._outputs.get(connector);

            // A failed detect says nothing about the monitors: keep them
            // as they are rather than dropping DDC/CI ones to software
            // dimming, which would dim them on top of their backlight.
            if (!displays && current && !current.pending)
                continue;

            // Keep what's there unless the bus changed, DDC/CI started
            // working, or it stopped working for good (writes fail and detect
            // agrees): a monitor that is just waking up can fail DDC/CI once,
            // and that shouldn't flip it to software dimming.
            const keep = current?.ddc
                ? !current.ddc.failing || display?.valid
                : !display?.valid;
            if (current && !current.pending && current.bus === bus && keep)
                continue;

            // eslint-disable-next-line no-await-in-loop
            let output = await this._ddcOutput(ddcutil, connector, key, bus,
                display?.valid ?? false);
            if (ddcutil !== this._ddcutil) {
                output?.destroy();
                return;
            }

            const attempts = this._ddcAttempts.get(key) ?? 0;
            if (output) {
                this._ddcCapable.add(key);
                this._ddcAttempts.delete(key);
            } else if (this._ddcCapable.has(key) && attempts < DDC_RETRY_MS.length) {
                // Had DDC/CI before (it went away while asleep, say): wait
                // for it to answer again instead of dimming in software
                this._ddcAttempts.set(key, attempts + 1);
                retryMs = Math.min(retryMs, DDC_RETRY_MS[attempts]);
                if (current?.pending)
                    continue;
                output = this._newOutput({connector, key, bus, pending: true});
            } else {
                this._ddcAttempts.delete(key);
                if (current && !current.ddc && !current.pending && current.bus === bus)
                    continue;
                output = this._newOutput({connector, key, bus});
            }

            this._outputs.get(connector)?.destroy();
            this._outputs.set(connector, output);
            changed = true;
        }

        if (changed)
            this._publish();
        if (retryMs !== Infinity)
            this._queueScan(retryMs);
    }

    // An output driven over DDC/CI, or null if the monitor doesn't answer
    async _ddcOutput(ddcutil, connector, key, bus, hasDdc) {
        if (!hasDdc)
            return null;

        const ddc = new DdcDisplay(ddcutil, bus);
        const state = await ddc.read().catch(e => {
            logError(e, `Reading brightness on i2c-${bus} failed`);
            return null;
        });
        if (!state || state.max <= 0 || ddcutil !== this._ddcutil)
            return null;
        return this._newOutput({connector, key, bus, ddc,
            value: state.value, max: state.max});
    }

    _newOutput(params) {
        const {connector, bus, ddc, pending} = params;
        let method;
        if (ddc)
            method = `DDC/CI on i2c-${bus}`;
        else if (pending)
            method = 'waiting for DDC/CI to answer again';
        else if (bus === null)
            method = 'software dimming (not found by ddcutil)';
        else
            method = `software dimming (no DDC/CI on i2c-${bus})`;
        console.log(`Dimmer Switch: ${connector}: ${method}`);

        // writes that keep failing: check whether DDC/CI is still there
        if (ddc)
            ddc.onFailed = () => this._queueScan(0);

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

        // the last detect failed, so monitors without a bus may just be
        // unknown rather than missing from ddcutil
        if (this._detectFailed && [...this._outputs.values()].some(o => o.bus === null))
            this._queueScan(0);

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
                if (state && state.max > 0 && this._outputs.get(output.connector) === output) {
                    output.destroy();
                    this._ddcCapable.add(output.key);
                    this._ddcAttempts.delete(output.key);
                    this._outputs.set(output.connector, this._newOutput({
                        connector: output.connector, key: output.key, bus: output.bus, ddc,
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

    // Drops the outputs of monitors that are gone; true if there were any
    _dropVanished() {
        const connectors = new Set(this._externalMonitors().map(m => m.get_connector()));
        let changed = false;
        for (const [connector, output] of this._outputs) {
            if (!connectors.has(connector)) {
                output.destroy();
                this._outputs.delete(connector);
                // it gets its retries again when it comes back
                this._ddcAttempts.delete(output.key);
                changed = true;
            }
        }
        if (changed)
            this._syncUnredirect();
        return changed;
    }

    // Brings back what the last disable() saw, for monitors still there
    _restore() {
        for (const monitor of this._externalMonitors()) {
            const connector = monitor.get_connector();
            const seen = lastSeen.outputs.get(connector);
            if (seen?.key !== monitorKey(monitor))
                continue;

            const ddc = seen.kind === 'ddc' ? new DdcDisplay(this._ddcutil, seen.bus) : null;
            this._outputs.set(connector, this._newOutput({
                connector, key: seen.key, bus: seen.bus, ddc,
                pending: seen.kind === 'pending',
                // software ones start undimmed, so restoring the saved
                // brightness applies the overlay again
                ...ddc ? {value: seen.value, max: seen.max} : {},
            }));
        }
        lastSeen.outputs.clear();
        if (this._outputs.size > 0)
            this._publish();
    }

    // Hands the outputs to BrightnessManager, which rebuilds its scales
    // (restoring each monitor's saved brightness) and the Quick Settings menu
    _publish() {
        this._updateOverlayGeometry();
        rebuildBrightnessManager();
        this._syncUnredirect();
    }

    _updateOverlayGeometry() {
        const logicalMonitors = global.backend.get_monitor_manager().get_logical_monitors();
        for (const output of this._outputs.values()) {
            if (!output.overlay)
                continue;

            const logicalMonitor = logicalMonitors.find(lm =>
                lm.get_monitors().some(m => m.get_connector() === output.connector));
            const geometry = logicalMonitor &&
                Main.layoutManager.monitors[logicalMonitor.get_number()];
            // Mirrored monitors share a logical monitor, and an overlay on it
            // covers all of them: draw one only if all are software-dimmed
            // (BrightnessManager gives them the same brightness), and once.
            const mirrored = logicalMonitor?.get_monitors().filter(m => m.is_active()) ?? [];
            const allSoftware = mirrored.every(m =>
                this._outputs.get(m.get_connector())?.overlay);
            const drawn = allSoftware && mirrored[0]?.get_connector() === output.connector;
            output.overlay.setGeometry(drawn ? geometry : null);
        }
        this._syncUnredirect();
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
