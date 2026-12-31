// Run with gjs -m tools/test-pinned.js
import {
    aggregateKeys, defaultPanelLabel, describePinnedSensor, movePinnedSensor, pinnedSensors, sensorSection, setSensorPinned,
} from '../helpers/pinned.js';

function check(actual, expected) {
    let [a, e] = [JSON.stringify(actual), JSON.stringify(expected)];
    if (a !== e)
        throw new Error(`Expected ${e}, got ${a}`);
}

check(pinnedSensors(['_default_icon_']), []);
check(pinnedSensors(['_a_', '_b_', '_a_']), ['_a_', '_b_']);

const list = ['a', 'b', 'c', 'd'];
check(movePinnedSensor(list, 'd', 'b'), ['a', 'd', 'b', 'c']);
check(movePinnedSensor(list, 'a', 'c'), ['b', 'c', 'a', 'd']);
check(movePinnedSensor(list, 'a', 'd'), ['b', 'c', 'd', 'a']);
check(movePinnedSensor(list, 'a', 'a'), null);
check(movePinnedSensor(list, 'a', undefined), null);
check(movePinnedSensor(list, 'dropped text', 'a'), null);
check(list, ['a', 'b', 'c', 'd']);

check(setSensorPinned(['a', 'b'], 'c', true), ['a', 'b', 'c']);
check(setSensorPinned(['_default_icon_'], 'a', true), ['a']);
check(setSensorPinned(['a', 'b'], 'a', false), ['b']);
check(setSensorPinned(['a'], 'a', false), ['_default_icon_']);

check(sensorSection('__network-rx_max__'), 'network');
check(sensorSection('_gpu#2_usage_'), 'gpu');
check(aggregateKeys(['_temperature_a_', '_fan_a_', '_fan_b_', '_memory_usage_', '_memory_free_']),
    ['__fan_avg__', '__fan_min__', '__fan_max__']);
check(aggregateKeys(['_network-rx_eth0_rx_']), ['__network-rx_boot__', '__network-rx_ses__', '__network-rx_max__']);

const describe = key => Object.values(describePinnedSensor(key));
check(describe('_memory_usage_'), ['Memory', 1, 'Usage', 'memory-symbolic.svg']);
check(describe('_system_load_1m_'), ['System', 1, 'Load 1m', 'system-symbolic.svg']);
check(describe('__network-rx_max__'), ['Network', 1, 'Device rx', 'network-download-symbolic.svg']);
check(describe('__network-tx_ses__'), ['Network', 1, 'Session tx', 'network-upload-symbolic.svg']);
check(describe('__temperature_avg__'), ['Temperature', 1, 'Average', 'temperature-symbolic.svg']);
check(describe('_gpu#2_usage_'), ['Graphics', 2, 'Usage', 'gpu-symbolic.svg']);
check(describe('_removed-group_thing_'), ['Removed', 1, 'Thing', 'system-symbolic.svg']);

check(defaultPanelLabel('_processor_usage_', false), 'CPU');
check(defaultPanelLabel('__temperature_avg__', false), 'TEMP');
check(defaultPanelLabel('_power_core_', false), 'PWR');
check(defaultPanelLabel('_swap_used_', false), 'SWAP');
check(defaultPanelLabel('__network-rx_max__', false), 'DL');
check(defaultPanelLabel('_network_public_ip_', false), 'NET');
check(defaultPanelLabel('_gpu#1_usage_', false), 'GPU');
check(defaultPanelLabel('_gpu#2_usage_', true), 'GPU2');
check(defaultPanelLabel('_removed_thing_', false), '');
print('Pinned sensor checks passed');
