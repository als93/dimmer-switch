// Unit tests for ddc.js against fake-ddcutil-unit. Run with test/run-unit.sh.

import GLib from 'gi://GLib';

import {Ddcutil, DdcDisplay, detectDisplays, matchDisplays} from '../dimmer-switch@als93.github.io/ddc.js';

const TMP = GLib.getenv('UNIT_TMP');
let failures = 0;
let dirs = 0;

function check(name, pass, detail = '') {
    if (!pass)
        failures++;
    print(`${pass ? 'PASS' : 'FAIL'} ${name}${detail ? `  [${detail}]` : ''}`);
}

// a fresh fake ddcutil state directory
function fake(files = {}) {
    const dir = `${TMP}/fake-${dirs++}`;
    GLib.mkdir_with_parents(dir, 0o755);
    for (const [name, contents] of Object.entries(files))
        GLib.file_set_contents(`${dir}/${name}`, contents);
    GLib.setenv('FAKE_DDC_DIR', dir, true);
    return name => {
        try {
            return new TextDecoder().decode(GLib.file_get_contents(`${dir}/${name}`)[1]).trim();
        } catch {
            return '';
        }
    };
}

function sleep(ms) {
    return new Promise(resolve => GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
        resolve();
        return GLib.SOURCE_REMOVE;
    }));
}

const DETECT = `Display 1
   I2C bus:  /dev/i2c-4
   DRM connector:           card1-DP-1
   Monitor:                 DEL:DELL U2720Q:ABC123

Invalid display
   I2C bus:  /dev/i2c-7
   DRM connector:           card1-eDP-1
   Monitor:                 BOE::
   DDC communication failed

Phantom display
   I2C bus:  /dev/i2c-9
   DRM connector:           card1-DP-3
   Monitor:                 DEL:DELL U2720Q:ABC123
`;

async function testDetect() {
    fake({'detect.txt': DETECT});
    const displays = await detectDisplays(new Ddcutil());
    check('detect parses display blocks', JSON.stringify(displays) === JSON.stringify([
        {bus: 4, valid: true, connector: 'DP-1', edid: 'DEL:DELL U2720Q:ABC123'},
        {bus: 7, valid: false, connector: 'eDP-1', edid: 'BOE::'},
        {bus: 9, valid: false, connector: 'DP-3', edid: 'DEL:DELL U2720Q:ABC123'},
    ]), JSON.stringify(displays));

    fake({'detect.txt': 'No displays found.\n', 'detect-fail': ''});
    const error = await detectDisplays(new Ddcutil()).then(() => null, e => e);
    check('a failed detect throws instead of reporting no displays', error !== null);

    fake();
    GLib.file_set_contents(`${GLib.getenv('FAKE_DDC_DIR')}/detect.txt`, new Uint8Array([
        ...new TextEncoder().encode('Display 1\n   I2C bus:  /dev/i2c-4\n   Monitor:  XYZ:Mon'),
        0xff, ...new TextEncoder().encode(':1\n')]));
    const odd = await detectDisplays(new Ddcutil()).catch(e => e);
    check('invalid UTF-8 in the output is tolerated', Array.isArray(odd) && odd[0]?.bus === 4, `${odd}`);
}

function testMatch() {
    const displays = [
        {bus: 3, valid: true, connector: null, edid: 'GSM:LG:'},
        {bus: 6, valid: true, connector: null, edid: 'GSM:LG:'},
        {bus: 4, valid: true, connector: 'DP-1', edid: 'DEL:U27:1'},
        {bus: 9, valid: false, connector: null, edid: 'AOC:24:'},
        {bus: 8, valid: true, connector: null, edid: 'AOC:24:'},
    ];
    const matches = matchDisplays([
        {connector: 'DP-1', edid: 'DEL:U27:1'},
        {connector: 'DP-2', edid: 'GSM:LG:'},
        {connector: 'DP-3', edid: 'GSM:LG:'},
        {connector: 'HDMI-A-1', edid: 'AOC:24:'},
    ], displays);
    check('the DRM connector decides first', matches.get('DP-1')?.bus === 4);
    check('identical monitors without a connector are not guessed',
        !matches.has('DP-2') && !matches.has('DP-3'));
    check('an unambiguous EDID matches, preferring a valid display over a phantom',
        matches.get('HDMI-A-1')?.bus === 8, `${matches.get('HDMI-A-1')?.bus}`);
    const claimed = matchDisplays([
        {connector: 'DP-1', edid: 'DEL:U27:1'},
        {connector: 'DP-9', edid: 'DEL:U27:1'},
    ], [{bus: 4, valid: true, connector: 'DP-1', edid: 'DEL:U27:1'}]);
    check('a display matched by connector is not handed out again by EDID', !claimed.has('DP-9'));
}

async function testWrites() {
    const file = fake();
    const display = new DdcDisplay(new Ddcutil(), 4);
    await display.read();
    for (let value = 20; value <= 60; value++) {
        display.write(value);
        // eslint-disable-next-line no-await-in-loop
        await sleep(10);
    }
    await sleep(800);
    const writes = file('writes.log').split('\n').length;
    check('writes are coalesced and end at the last value',
        file('value-4') === '60' && writes < 15, `${writes} writes, value ${file('value-4')}`);
}

async function testStale() {
    fake({'value-4': '50', 'delay-4': '0.3'});
    const display = new DdcDisplay(new Ddcutil(), 4);
    const read = display.read();
    display.write(80);
    const state = await read;
    check('a read overtaken by a write is marked stale', state?.stale === true);
}

async function testQueues() {
    const file = fake({'delay-7': '1'});
    const ddcutil = new Ddcutil();
    const start = GLib.get_monotonic_time();
    new DdcDisplay(ddcutil, 7).read({probe: true}).catch(() => {});
    new DdcDisplay(ddcutil, 4).write(80);
    while (file('value-4') !== '80')
        // eslint-disable-next-line no-await-in-loop
        await sleep(20);
    const ms = (GLib.get_monotonic_time() - start) / 1000;
    check('a slow bus doesn\'t hold up writes on another', ms < 800, `${Math.round(ms)} ms`);

    fake({'detect.txt': DETECT, 'delay-4': '0.5'});
    const order = [];
    new DdcDisplay(ddcutil, 4).read().then(() => order.push('read'));
    await detectDisplays(ddcutil).then(() => order.push('detect'));
    check('detect waits for bus operations in flight', order.join() === 'read,detect', order.join());
}

async function testTimeout() {
    fake({'delay-4': '5'});
    const start = GLib.get_monotonic_time();
    const error = await new DdcDisplay(new Ddcutil({timeoutMs: 300}), 4).read().then(() => null, e => e);
    const ms = (GLib.get_monotonic_time() - start) / 1000;
    check('a hung ddcutil is killed after the timeout', error !== null && ms < 2000,
        `${Math.round(ms)} ms: ${error?.message}`);
}

async function testFailedWrites() {
    const file = fake({'value-4': '50', 'fail-4': ''});
    const display = new DdcDisplay(new Ddcutil(), 4);
    let failed = 0;
    display.onFailed = () => failed++;
    await display.read();
    display.write(30);
    await sleep(600);
    check('writes that keep failing report it once', display.failing && failed === 1);

    GLib.unlink(`${GLib.getenv('FAKE_DDC_DIR')}/fail-4`);
    display.write(30);
    await sleep(400);
    check('the same value goes out again after a failure', file('value-4') === '30' && !display.failing,
        `value-4=${file('value-4')}`);
}

async function main() {
    await testDetect();
    testMatch();
    await testWrites();
    await testStale();
    await testQueues();
    await testTimeout();
    await testFailedWrites();
    print(failures ? `\n${failures} failed` : '\nall passed');
}

const loop = new GLib.MainLoop(null, false);
main().catch(e => {
    failures++;
    print(`FAIL crashed: ${e}\n${e.stack}`);
}).finally(() => loop.quit());
loop.run();
// eslint-disable-next-line no-restricted-globals
imports.system.exit(failures ? 1 : 0);
