// SPDX-License-Identifier: GPL-3.0-or-later
//
// DDC/CI monitor brightness through the ddcutil command line tool.
//
// Free of GNOME Shell imports, so it can be tested with plain gjs.

import Gio from 'gi://Gio';

Gio._promisify(Gio.Subprocess.prototype, 'communicate_utf8_async');

const VCP_BRIGHTNESS = '10';

export function isCancelled(error) {
    return error.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED) ?? false;
}

// Runs ddcutil, one invocation at a time: concurrent access to the I2C buses
// (a detect while a write is in flight, say) makes DDC/CI transfers fail.
export class Ddcutil {
    constructor() {
        this._queue = Promise.resolve();
        this._cancellable = new Gio.Cancellable();
    }

    // Resolves to {ok, output}, with stdout and stderr combined
    run(...args) {
        const result = this._queue.then(() => this._spawn(args));
        this._queue = result.catch(() => {});
        return result;
    }

    async _spawn(args) {
        this._cancellable.set_error_if_cancelled();
        const proc = Gio.Subprocess.new(['ddcutil', ...args],
            Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_MERGE);
        try {
            const [output] = await proc.communicate_utf8_async(null, this._cancellable);
            return {ok: proc.get_successful(), output: output ?? ''};
        } catch (e) {
            proc.force_exit();
            throw e;
        }
    }

    // Kills the running ddcutil and fails everything still queued
    destroy() {
        this._cancellable.cancel();
    }
}

// Every display `ddcutil detect` reports, as {bus, valid, connector, edid}:
// `valid` is false when the monitor doesn't answer DDC/CI, `connector` is the
// DRM connector name ("HDMI-A-1") and `edid` is "MFG:model:serial".
export async function detectDisplays(ddcutil) {
    const {output} = await ddcutil.run('detect', '--brief');
    return output.split(/\n(?=\S)/).flatMap(block => {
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

    async _flush() {
        this._flushing = true;
        try {
            while (this._target !== this._written) {
                const value = this._target;
                // eslint-disable-next-line no-await-in-loop
                const {ok, output} = await this._ddcutil.run('--bus', `${this.bus}`,
                    '--skip-ddc-checks', '--noverify', 'setvcp', VCP_BRIGHTNESS, `${value}`);
                this._written = value;
                if (!ok) {
                    console.warn(`Dimmer Switch: i2c-${this.bus}: ` +
                        `setting brightness ${value} failed: ${output.trim()}`);
                }
            }
        } finally {
            this._flushing = false;
        }
    }
}
