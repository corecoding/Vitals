/* Helpers for the list of sensors pinned to the panel (hot-sensors), shared by shell and preferences. */

import { sensorCatalog } from './catalog.js';

const DEFAULT_ICON_KEY = '_default_icon_';

// keys renamed for issue #225; the panel still accepts the old spelling
const legacyKeys = {
    '__max_network-download__': '__network-rx_max__',
    '__max_network-upload__': '__network-tx_max__',
};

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

export function normalizePinnedKey(key) {
    return legacyKeys[key] ?? key;
}

// Real sensors in panel order, without the placeholder icon or duplicates.
export function pinnedSensors(hotSensors) {
    return [...new Set(hotSensors.map(normalizePinnedKey))].filter(key => key !== DEFAULT_ICON_KEY);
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

// Untranslated display parts for a pinned sensor. Labels are lowercased when keys
// are built, so prefer the label reported by the sensor itself when there is one.
export function describePinnedSensor(key) {
    let isAggregate = key.startsWith('__');
    let inner = key.replace(/^_+|_+$/g, '');
    let split = inner.indexOf('_');
    let type = split < 0 ? inner : inner.slice(0, split);
    let rest = split < 0 ? '' : inner.slice(split + 1);

    let [typeName, variant] = type.split('-');
    let [group, number] = typeName.split('#');

    let label = ucFirst(rest.replaceAll('_', ' '));
    if (isAggregate) {
        if (group === 'network' && rest in networkAggregateLabels)
            label = `${networkAggregateLabels[rest]} ${variant}`;
        else if (rest in aggregateLabels)
            label = aggregateLabels[rest];
    }

    let icons = sensorCatalog[group] ?? sensorCatalog['system'];
    return {
        group: group === 'gpu' ? 'Graphics' : ucFirst(group),
        number: number ? parseInt(number) : 1,
        label: label || ucFirst(group),
        icon: icons['icon-' + variant] ?? icons['icon'],
    };
}
