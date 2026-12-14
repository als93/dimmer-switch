// Runs ddc.js against the real ddcutil and monitors. Read-only: it only
// detects displays and reads brightness. Run on the host:
//   gjs -m test/ddc-test.js

import GLib from 'gi://GLib';

import {Ddcutil, DdcDisplay, detectDisplays} from '../dimmer-switch@als93.github.io/ddc.js';

const loop = new GLib.MainLoop(null, false);
const ddcutil = new Ddcutil();

async function main() {
    const displays = await detectDisplays(ddcutil);
    print(JSON.stringify(displays, null, 1));

    for (const {bus, connector} of displays) {
        const start = GLib.get_monotonic_time();
        // eslint-disable-next-line no-await-in-loop
        const state = await new DdcDisplay(ddcutil, bus).read({probe: true});
        const ms = Math.round((GLib.get_monotonic_time() - start) / 1000);
        print(`i2c-${bus} ${connector}: ${state ? `brightness ${state.value}/${state.max}` : 'no DDC/CI'} (${ms} ms)`);
    }
}

main().catch(e => logError(e)).finally(() => loop.quit());
loop.run();
