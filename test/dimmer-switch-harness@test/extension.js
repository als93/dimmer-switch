// Test harness for Dimmer Switch, loaded by run-headless.sh into a
// throwaway headless GNOME Shell with two virtual monitors and fake-ddcutil:
// Meta-0 answers DDC/CI, Meta-1 only starts to halfway through the test.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

Gio._promisify(Shell.Screenshot.prototype, 'screenshot');

const UUID = 'dimmer-switch@als93.github.io';
const OUT = GLib.getenv('MB_TEST_OUT');
const FAKE = GLib.getenv('FAKE_DDC_DIR');

const results = [];

function check(name, pass, detail = '') {
    results.push({pass: !!pass, name, detail: `${detail}`});
}

function sleep(ms) {
    return new Promise(resolve => GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
        resolve();
        return GLib.SOURCE_REMOVE;
    }));
}

async function until(condition, timeoutMs = 10000) {
    for (let waited = 0; waited < timeoutMs; waited += 100) {
        if (condition())
            return true;
        // eslint-disable-next-line no-await-in-loop
        await sleep(100);
    }
    return !!condition();
}

function fakeFile(name) {
    try {
        return new TextDecoder().decode(GLib.file_get_contents(`${FAKE}/${name}`)[1]).trim();
    } catch {
        return null;
    }
}

const fakeWrites = () => (fakeFile('writes.log') ?? '').split('\n').filter(Boolean).length;

async function screenshot(name) {
    const stream = Gio.File.new_for_path(`${OUT}/${name}.png`)
        .replace(null, false, Gio.FileCreateFlags.NONE, null);
    await new Shell.Screenshot().screenshot(false, stream);
    stream.close(null);
}

const manager = () => Main.brightnessManager;
const impl = () => Main.extensionManager.lookup(UUID)?.stateObj;
const connectorOf = scale => scale.monitor.get_monitors()[0].get_connector();
const scaleFor = connector => manager().scales.find(s => connectorOf(s) === connector);
const outputFor = connector => impl()?._outputs?.get(connector);
const overlayGroup = () =>
    global.stage.get_children().find(a => a.name === 'dimmer-switch-overlays');
const allMonitors = () => global.backend.get_monitor_manager().get_logical_monitors()
    .flatMap(lm => lm.get_monitors());
const near = (a, b) => Math.abs(a - b) < 0.011;

async function reopenQuickSettings() {
    const {menu} = Main.panel.statusArea.quickSettings;
    impl()._lastRefresh = 0;
    menu.close(false);
    await sleep(100);
    menu.open(false);
}

async function run() {
    await until(() => !Main.layoutManager._startingUp, 20000);
    const quickSettings = Main.panel.statusArea.quickSettings;

    check('virtual monitors', true, allMonitors().map(m => m.get_connector()).join(', '));
    const ext = Main.extensionManager.lookup(UUID);
    check('extension is active', ext?.state === 1, `state=${ext?.state} error=${ext?.error}`);

    check('both monitors get a brightness scale', await until(() => manager().scales.length === 2),
        manager().scales.map(s => `${connectorOf(s)} "${s.name}"`).join(', '));
    check('Meta-0 is driven over DDC/CI on i2c-90', outputFor('Meta-0')?.ddc?.bus === 90);
    check('Meta-1 (no DDC/CI) falls back to software dimming',
        outputFor('Meta-1')?.overlay && outputFor('Meta-1').bus === 91);
    check('Meta-0 slider starts at the monitor\'s own brightness (70)',
        near(scaleFor('Meta-0')?.value, 0.7), scaleFor('Meta-0')?.value);

    // Dragging a slider: 41 steps 10 ms apart
    const writesBefore = fakeWrites();
    for (let value = 20; value <= 60; value++) {
        scaleFor('Meta-0').value = value / 100;
        // eslint-disable-next-line no-await-in-loop
        await sleep(10);
    }
    check('dragging the Meta-0 slider ends at its final value (60)',
        await until(() => fakeFile('value-90') === '60'), `value-90=${fakeFile('value-90')}`);
    await sleep(400);
    const writes = fakeWrites() - writesBefore;
    check('DDC/CI writes are coalesced while dragging', writes > 0 && writes < 15,
        `${writes} writes for 41 slider steps`);

    // Software dimming
    scaleFor('Meta-1').value = 0.3;
    await sleep(100);
    const overlay = outputFor('Meta-1').overlay._actor;
    const expected = Math.round(0.7 * 0.85 * 255);
    check('Meta-1 at 30 % shows the dimming overlay', overlay.visible && overlay.opacity === expected,
        `visible=${overlay.visible} opacity=${overlay.opacity} expected=${expected}`);
    const geometry = Main.layoutManager.monitors[scaleFor('Meta-1').monitor.get_number()];
    check('the overlay covers exactly Meta-1',
        overlay.x === geometry.x && overlay.y === geometry.y &&
        overlay.width === geometry.width && overlay.height === geometry.height,
        `overlay ${overlay.x},${overlay.y} ${overlay.width}x${overlay.height}, ` +
        `monitor ${geometry.x},${geometry.y} ${geometry.width}x${geometry.height}`);
    check('the overlay is on top of everything', global.stage.get_last_child() === overlayGroup());
    check('unredirection is off while dimming', impl()._unredirectDisabled === true);

    // The main slider moves every monitor, keeping their ratios
    const before = manager().scales.map(s => s.value);
    manager().globalScale.value /= 2;
    await sleep(100);
    const after = manager().scales.map(s => s.value);
    check('the main slider scales all monitors', after.every((v, i) => near(v, before[i] / 2)),
        `${before.map(v => v.toFixed(2))} -> ${after.map(v => v.toFixed(2))}`);
    check('...including over DDC/CI', await until(() => fakeFile('value-90') === '30'),
        `value-90=${fakeFile('value-90')}`);

    // Quick Settings UI
    quickSettings.menu.open(false);
    await sleep(300);
    const item = quickSettings._brightness.quickSettingsItems[0];
    check('Quick Settings shows the brightness slider with a per-monitor menu',
        item.visible && item.menuEnabled, `visible=${item.visible} menuEnabled=${item.menuEnabled}`);
    item.menu.open(false);
    await sleep(600);
    const labels = item._monitorBrightnessSection._getMenuItems()
        .filter(i => i.label).map(i => i.label.text);
    check('the menu lists one slider per monitor', labels.length === 2, labels.join(' | '));
    await screenshot('quick-settings');
    item.menu.close(false);

    // DDC/CI switched on in the monitor's menu while logged in
    GLib.file_set_contents(`${FAKE}/enable-91`, '');
    await reopenQuickSettings();
    check('Meta-1 switches to DDC/CI once it answers (on opening Quick Settings)',
        await until(() => outputFor('Meta-1')?.ddc));
    check('...its overlay is removed', await until(() => overlayGroup()?.get_n_children() === 0));
    check('...unredirection is back on', impl()._unredirectDisabled === false);
    const expect91 = `${Math.round(scaleFor('Meta-1').value * 100)}`;
    check('...and the slider value is applied over DDC/CI',
        await until(() => fakeFile('value-91') === expect91), `value-91=${fakeFile('value-91')} want ${expect91}`);

    // Brightness changed with the monitor's own buttons
    GLib.file_set_contents(`${FAKE}/value-90`, '33');
    await reopenQuickSettings();
    check('changes made with the monitor\'s buttons show up on the slider',
        await until(() => near(scaleFor('Meta-0').value, 0.33)), scaleFor('Meta-0').value);
    quickSettings.menu.close(false);

    // Disable / enable
    Main.extensionManager.disableExtension(UUID);
    check('disable removes the external scales', await until(() => manager().scales.length === 0),
        manager().scales.length);
    check('disable removes the overlay group', !overlayGroup());
    check('disable restores Meta.Monitor.get_backlight',
        allMonitors().every(m => m.get_backlight() === null));
    Main.extensionManager.enableExtension(UUID);
    check('re-enabling brings the scales back', await until(() => manager().scales.length === 2, 15000),
        manager().scales.length);
}

let started = false;

export default class Harness extends Extension {
    enable() {
        // disabling Dimmer Switch also disables and re-enables this
        // harness (GNOME keeps extension order), which must not run twice
        if (started)
            return;
        started = true;

        run()
            .catch(e => check('harness crashed', false, `${e}\n${e.stack}`))
            .finally(() => {
                GLib.file_set_contents(`${OUT}/report.json`, JSON.stringify(results, null, 1));
                GLib.file_set_contents(`${OUT}/done`, '');
            });
    }

    disable() {
    }
}
