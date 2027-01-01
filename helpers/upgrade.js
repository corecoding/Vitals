/* Carries settings saved by an older version over to the current layout. Runs in shell and preferences. */

import GLib from 'gi://GLib';

import { PanelIndicator } from './pinned.js';

const SETTINGS_VERSION = 1;

const swapKey = key => key.replace(/^_memory_swap_/, '_swap_');

export function upgradeSettings(settings) {
    if (settings.get_int('settings-version') >= SETTINGS_VERSION)
        return;

    // hide-icons became the Values only indicator
    if (settings.get_boolean('hide-icons'))
        settings.set_int('panel-indicator', PanelIndicator.NONE);

    // swap was part of the memory group, so it was only visible when both were on
    if (!settings.get_boolean('show-memory') || !settings.get_boolean('include-memory-swap'))
        settings.set_boolean('show-swap', false);

    let pinned = settings.get_strv('hot-sensors');
    if (pinned.some(key => key !== swapKey(key)))
        settings.set_strv('hot-sensors', pinned.map(swapKey));

    let labels = Object.entries(settings.get_value('panel-text-labels').deepUnpack());
    if (labels.some(([key]) => key !== swapKey(key))) {
        labels = Object.fromEntries(labels.map(([key, text]) => [swapKey(key), text]));
        settings.set_value('panel-text-labels', new GLib.Variant('a{ss}', labels));
    }

    // rules for all of memory applied to swap too; rules for one sensor move with it
    let colors = settings.get_strv('memory-colors');
    if (colors.length > 0) {
        let isSwap = entry => entry.includes(' sensor:_memory_swap_');
        settings.set_strv('swap-colors', colors.filter(entry => isSwap(entry) || !entry.includes(' sensor:'))
            .map(entry => entry.replace(' sensor:_memory_swap_', ' sensor:_swap_')));
        settings.set_strv('memory-colors', colors.filter(entry => !isSwap(entry)));
    }

    settings.set_int('settings-version', SETTINGS_VERSION);
}
