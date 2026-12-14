// SPDX-License-Identifier: GPL-3.0-or-later
//
// DDC/CI monitor brightness through the ddcutil command line tool.
//
// Free of GNOME Shell imports, so it can be tested with plain gjs.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

Gio._promisify(Gio.Subprocess.prototype, 'communicate_async');

const VCP_BRIGHTNESS = '10';
const WRITE_TRIES = 2;

export function isCancelled(error) {
    return error.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED) ?? false;
}

// Runs ddcutil. Invocations on one I2C bus (`--bus N`) run one at a time,
// different buses in parallel, and anything else (a detect) alone:
// concurrent access to a bus (a detect while a write is in flight, say)
// makes DDC/CI transfers fail. An invocation that hangs (a dock wedging the
// bus, say) is killed after a timeout rather than blocking the queue.
export class Ddcutil {
    constructor({timeoutMs = 10000, detectTimeoutMs = 30000} = {}) {
        this._timeoutMs = timeoutMs;
        this._detectTimeoutMs = detectTimeoutMs;
        this._exclusive = Promise.resolve();
        this._buses = new Map(); // bus → last queued invocation on it
        this._timeouts = new Set();
        this._cancellable = new Gio.Cancellable();
    }

    // Resolves to {ok, output}, with stdout and stderr combined
    run(...args) {
        const busIndex = args.indexOf('--bus');
        const bus = busIndex >= 0 ? args[busIndex + 1] : null;
        const after = bus === null
            ? Promise.all([this._exclusive, ...this._buses.values()])
            : Promise.all([this._exclusive, this._buses.get(bus)]);
        const result = after.then(() =>
            this._spawn(args, bus === null ? this._detectTimeoutMs : this._timeoutMs));
        const done = result.catch(() => {});
        if (bus === null) {
            this._exclusive = done;
            this._buses.clear();
        } else {
            this._buses.set(bus, done);
        }
        return result;
    }

    async _spawn(args, timeoutMs) {
        this._cancellable.set_error_if_cancelled();
        const proc = Gio.Subprocess.new(['ddcutil', ...args],
            Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_MERGE);
        // cancelled by destroy() or the timeout; killing ddcutil alone may not
        // end the wait, as a child of it can hold the pipe open
        const cancellable = new Gio.Cancellable();
        const cancelId = this._cancellable.connect(() => cancellable.cancel());
        let timedOut = false;
        const timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, timeoutMs, () => {
            this._timeouts.delete(timeoutId);
            timedOut = true;
            cancellable.cancel();
            return GLib.SOURCE_REMOVE;
        });
        this._timeouts.add(timeoutId);
        try {
            // decoded leniently: EDID strings aren't guaranteed to be UTF-8
            const [stdout] = await proc.communicate_async(null, cancellable);
            const output = new TextDecoder().decode(stdout?.toArray() ?? new Uint8Array());
            return {ok: proc.get_successful(), output};
        } catch (e) {
            proc.force_exit();
            if (timedOut && !this._cancellable.is_cancelled())
                throw new Error(`ddcutil ${args.join(' ')} timed out after ${timeoutMs} ms`);
            throw e;
        } finally {
            this._cancellable.disconnect(cancelId);
            if (this._timeouts.delete(timeoutId))
                GLib.source_remove(timeoutId);
        }
    }

    // Kills the running ddcutil and fails everything still queued
    destroy() {
        this._cancellable.cancel();
        this._timeouts.forEach(id => GLib.source_remove(id));
        this._timeouts.clear();
    }
}

// Every display `ddcutil detect` reports, as {bus, valid, connector, edid}:
// `valid` is false when the monitor doesn't answer DDC/CI, `connector` is the
// DRM connector name ("HDMI-A-1") and `edid` is "MFG:model:serial".
// Throws when ddcutil fails without listing any display, so callers can tell
// a failed detect (no access to /dev/i2c-*, say) from "no monitors".
export async function detectDisplays(ddcutil) {
    const {ok, output} = await ddcutil.run('detect', '--brief');
    const displays = output.split(/\n(?=\S)/).flatMap(block => {
        const bus = block.match(/\/dev\/i2c-(\d+)/)?.[1];
        if (bus === undefined)
            return [];
        return [{
            bus: Number(bus),
            valid: block.startsWith('Display'),
            connector: block.match(/DRM[_ ]connector:\s*card\d+-(\S+)/)?.[1] ?? null,
            edid: block.match(/Monitor:[ \t]*(\S.*)/)?.[1].trim() ?? null,
        }];
    });
    if (!ok && displays.length === 0)
        throw new Error(`ddcutil detect failed: ${output.trim()}`);
    return displays;
}

// Pairs monitors ({connector, edid}) with detected displays, as a Map from
// connector to display. The DRM connector decides when ddcutil knows it.
// Otherwise the EDID does, but only when it's unambiguous: two identical
// monitors without a serial number can't be told apart, and guessing would
// point both sliders at one of them.
export function matchDisplays(monitors, displays) {
    const matches = new Map();
    const claimed = new Set();
    for (const monitor of monitors) {
        const display = displays.find(d => d.connector === monitor.connector);
        if (display) {
            matches.set(monitor.connector, display);
            claimed.add(display);
        }
    }

    for (const monitor of monitors) {
        if (matches.has(monitor.connector))
            continue;

        const twins = monitors.filter(m => !matches.has(m.connector) && m.edid === monitor.edid);
        let candidates = displays.filter(d =>
            !claimed.has(d) && d.edid !== null && d.edid === monitor.edid);
        // a phantom display repeats the EDID of the real one
        if (candidates.some(d => d.valid))
            candidates = candidates.filter(d => d.valid);
        if (twins.length === 1 && candidates.length === 1) {
            matches.set(monitor.connector, candidates[0]);
            claimed.add(candidates[0]);
        }
    }
    return matches;
}

// Brightness (VCP feature 0x10) of the monitor on one I2C bus
export class DdcDisplay {
    constructor(ddcutil, bus) {
        this.bus = bus;
        this._ddcutil = ddcutil;
        this._requests = 0; // bumped by write(), so reads can tell they're stale
        this._target = null;
        this._written = null;
        this._flushing = false;
        // true while writes keep failing (DDC/CI switched off in the
        // monitor's menu, say); `onFailed` is called when that starts
        this.failing = false;
        this.onFailed = null;
    }

    // Resolves to {value, max, stale}, or null if the monitor didn't answer;
    // `stale` means a write was requested meanwhile, so `value` is outdated.
    // A probe keeps ddcutil's DDC/CI checks (but gives up quickly), for
    // monitors not known to work; otherwise they're skipped to save time.
    async read({probe = false} = {}) {
        const requests = this._requests;
        const options = probe ? ['--maxtries', '2,2,2'] : ['--skip-ddc-checks'];
        const {output} = await this._ddcutil.run('--bus', `${this.bus}`,
            ...options, '--brief', 'getvcp', VCP_BRIGHTNESS);
        const match = output.match(/^VCP 10 C (\d+) (\d+)/m);
        if (!match)
            return null;

        const value = Number(match[1]);
        const stale = requests !== this._requests;
        if (!stale && !this._flushing)
            this._written = value;
        this.failing = false;
        return {value, max: Number(match[2]), stale};
    }

    // Writes are coalesced: while one is in flight only the newest value is
    // kept, so dragging a slider never builds up a backlog.
    write(value) {
        this._requests++;
        this._target = value;
        if (this._flushing)
            return;

        this._flush().catch(e => {
            if (!isCancelled(e))
                console.warn(`Dimmer Switch: i2c-${this.bus}: ${e.message}`);
        });
    }

    // A failed write is tried again, then given up on with `_written` left
    // unknown, so the next write goes out even if it's the same value.
    async _flush() {
        this._flushing = true;
        let failures = 0;
        try {
            while (this._target !== this._written) {
                const value = this._target;
                let error;
                try {
                    // eslint-disable-next-line no-await-in-loop
                    const {ok, output} = await this._ddcutil.run('--bus', `${this.bus}`,
                        '--skip-ddc-checks', '--noverify', 'setvcp', VCP_BRIGHTNESS, `${value}`);
                    error = ok ? null : output.trim();
                } catch (e) {
                    if (isCancelled(e))
                        throw e;
                    error = e.message;
                }

                if (error === null) {
                    this._written = value;
                    this.failing = false;
                    failures = 0;
                    continue;
                }
                console.warn(`Dimmer Switch: i2c-${this.bus}: setting brightness ${value} failed: ${error}`);
                if (++failures >= WRITE_TRIES) {
                    this._written = null;
                    if (!this.failing) {
                        this.failing = true;
                        this.onFailed?.();
                    }
                    break;
                }
            }
        } finally {
            this._flushing = false;
        }
    }
}
