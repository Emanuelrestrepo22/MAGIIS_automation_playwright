// Unit de F5SpecSupport (puro). Run: npx tsx --test tests/mobile/appium/harness/F5SpecSupport.unit.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildF5SpecArgs, evaluateF5SpecGates, f5SpecCloseGates, readF5SpecInputs } from './F5SpecSupport';

test('readF5SpecInputs: vacíos y espacios -> null; valores recortados', () => {
	assert.deepEqual(readF5SpecInputs({}), { carrier: null, handoffFile: null, device: null, profileOverride: null });
	assert.deepEqual(
		readF5SpecInputs({ F5_CARRIER: ' 1901 ', F5_HANDOFF_FILE: '  ', F5_DEVICE: 'emulator-5554', DRIVER_PROFILE: 'fr-1901' }),
		{ carrier: '1901', handoffFile: null, device: 'emulator-5554', profileOverride: 'fr-1901' }
	);
});

test('gates del spec: cerrados salvo F5_APP_CLOSE=1 Y F5_APP_CLOSE_CONFIRM=1 (valor exacto)', () => {
	assert.deepEqual(
		f5SpecCloseGates({}).map(g => g.label),
		['F5_APP_CLOSE=1', 'F5_APP_CLOSE_CONFIRM=1']
	);
	assert.deepEqual(evaluateF5SpecGates({}), { open: false, missing: ['F5_APP_CLOSE=1', 'F5_APP_CLOSE_CONFIRM=1'] });
	assert.deepEqual(evaluateF5SpecGates({ F5_APP_CLOSE: '1' }).missing, ['F5_APP_CLOSE_CONFIRM=1']);
	assert.deepEqual(evaluateF5SpecGates({ F5_APP_CLOSE_CONFIRM: '1' }).missing, ['F5_APP_CLOSE=1']);
	assert.deepEqual(evaluateF5SpecGates({ F5_APP_CLOSE: 'true', F5_APP_CLOSE_CONFIRM: 'yes' }).open, false);
	assert.deepEqual(evaluateF5SpecGates({ F5_APP_CLOSE: '1', F5_APP_CLOSE_CONFIRM: '1' }), { open: true, missing: [] });
});

test('buildF5SpecArgs: dryRun siempre; confirm solo con F5_APP_CLOSE_CONFIRM=1; omite campos nulos', () => {
	const inputs = { carrier: '1521', handoffFile: null, device: 'emulator-5554', profileOverride: null };
	const closed = buildF5SpecArgs({ inputs, profileId: 'test-default', env: {} });
	assert.deepEqual(closed, {
		profile: 'test-default',
		carrier: '1521',
		device: 'emulator-5554',
		dryRun: true,
		confirm: false,
		stepMeters: 30,
		intervalMs: 2_000
	});
	assert.equal(buildF5SpecArgs({ inputs, profileId: 'test-default', env: { F5_APP_CLOSE_CONFIRM: '1' } }).confirm, true);
	assert.ok(!('handoff' in closed));
});
