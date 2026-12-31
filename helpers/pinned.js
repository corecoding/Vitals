/* Helpers for the list of sensors pinned to the panel (hot-sensors), shared by shell and preferences. */

import { sensorCatalog } from './catalog.js';

const DEFAULT_ICON_KEY = '_default_icon_';

// panel-indicator values, in the order of the drop-down in prefs.ui
export const PanelIndicator = { ICON: 0, TEXT: 1, TEXT_ABOVE: 2, NONE: 3 };

// The hide-icons switch became the None indicator. Carry it over once for people upgrading.
export function importHideIcons(settings) {
    if (!settings.get_boolean('hide-icons'))
        return;

    settings.set_int('panel-indicator', PanelIndicator.NONE);
    settings.reset('hide-icons');
}

const aggregateLabels = {
    'avg': 'Average',
    'min': 'Minimum',
    'max': 'Maximum',
};

const networkAggregateLabels = {
    'boot': 'Boot',
    'ses': 'Session',
    'max': 'Device',
};

function ucFirst(text) {
    return text.charAt(0).toUpperCase() + text.slice(1);
}

// Real sensors in panel order, without the placeholder icon or duplicates.
export function pinnedSensors(hotSensors) {
    return [...new Set(hotSensors)].filter(key => key !== DEFAULT_ICON_KEY);
}

// Give key the position targetKey holds now, shifting the sensors in between.
export function movePinnedSensor(hotSensors, key, targetKey) {
    let sensors = pinnedSensors(hotSensors);
    let from = sensors.indexOf(key);
    let to = sensors.indexOf(targetKey);
    if (from < 0 || to < 0 || from === to)
        return null;

    sensors.splice(from, 1);
    sensors.splice(to, 0, key);
    return sensors;
}

// Text the top bar shows for a sensor without a custom label, e.g. 'CPU' or 'GPU2'.
export function defaultPanelLabel(key, multipleGpus) {
    let [type, word] = key.replace(/^_+/, '').split('_');
    let [typeName, variant] = type.split('-');
    let [group, number] = typeName.split('#');
    if (group === 'memory')
        variant = word;

    let labels = sensorCatalog[group];
    let text = labels?.['text-' + variant] ?? labels?.['text'] ?? '';
    return number && multipleGpus ? text + number : text;
}

// Untranslated display parts for a pinned sensor. Labels are lowercased when keys
// are built, so prefer the label reported by the sensor itself when there is one.
export function describePinnedSensor(key) {
    let [type, ...words] = key.replace(/^_+|_+$/g, '').split('_');
    let name = words.join(' ');
    let [typeName, variant] = type.split('-');
    let [group, number] = typeName.split('#');

    let label = ucFirst(name);
    if (key.startsWith('__')) {
        if (group === 'network' && name in networkAggregateLabels)
            label = `${networkAggregateLabels[name]} ${variant}`;
        else if (name in aggregateLabels)
            label = aggregateLabels[name];
    }

    let icons = sensorCatalog[group] ?? sensorCatalog['system'];
    return {
        group: group === 'gpu' ? 'Graphics' : ucFirst(group),
        number: number ? parseInt(number) : 1,
        label: label || ucFirst(group),
        icon: icons['icon-' + variant] ?? icons['icon'],
    };
}
