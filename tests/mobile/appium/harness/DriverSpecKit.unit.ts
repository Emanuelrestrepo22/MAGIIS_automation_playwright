// Unit de las piezas puras de DriverSpecKit (sin Appium ni Playwright runner).
// Run: npx tsx --test tests/mobile/appium/harness/DriverSpecKit.unit.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getDriverProfile } from '../driver/DriverProfiles';
import {
	environmentSkipReason,
	isPendingXrayKey,
	missingProfileKeys,
	newRunLabel,
	resolveDriverSpecProfile,
	xrayKeyAnnotations
} from './DriverSpecKit';

test('xrayKeyAnnotations: key real -> annotation tms; placeholder/ inválida -> nada', () => {
	assert.deepEqual(xrayKeyAnnotations('TM-1234'), [{ type: 'tms', description: 'TM-1234' }]);
	assert.deepEqual(xrayKeyAnnotations(' MG-7 '), [{ type: 'tms', description: 'MG-7' }]);
	assert.deepEqual(xrayKeyAnnotations('TODO_TM_KEY_DRIVER_LOGIN'), []);
	assert.deepEqual(xrayKeyAnnotations(''), []);
	assert.deepEqual(xrayKeyAnnotations('tm-12'), []);
	assert.equal(isPendingXrayKey('TODO_TM_KEY_X'), true);
	assert.equal(isPendingXrayKey('TM-1'), false);
});

test('resolveDriverSpecProfile: default test-default; override por DRIVER_PROFILE; desconocido falla', () => {
	assert.equal(resolveDriverSpecProfile({}).id, 'test-default');
	assert.equal(resolveDriverSpecProfile({ DRIVER_PROFILE: ' fr-1901 ' }).id, 'fr-1901');
	assert.throws(() => resolveDriverSpecProfile({ DRIVER_PROFILE: 'nope' }), /desconocido/);
});

test('environmentSkipReason: prod bloqueado; test/uat/savio permitidos', () => {
	assert.match(environmentSkipReason('prod') ?? '', /PROD/);
	for (const e of ['test', 'uat', 'savio'] as const) assert.equal(environmentSkipReason(e), null);
});

test('missingProfileKeys: nombra claves, nunca valores', () => {
	const p = getDriverProfile('test-default');
	assert.deepEqual(missingProfileKeys(p, {}), ['DRIVER_EMAIL', 'DRIVER_PASSWORD', 'DRIVER_DISPLAY_NAME']);
	assert.deepEqual(missingProfileKeys(p, { DRIVER_EMAIL: 'a', DRIVER_PASSWORD: 'b', DRIVER_DISPLAY_NAME: 'c' }), []);
});

test('newRunLabel: <spec>-<yyyymmddThhmmss>', () => {
	assert.equal(newRunLabel('driver-login', new Date('2026-11-13T10:20:30.456Z')), 'driver-login-20261113T102030');
});
