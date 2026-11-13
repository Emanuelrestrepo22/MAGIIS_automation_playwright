/**
 * F5SpecSupport — piezas puras del spec `driver-f5-app-close` (sin Appium ni adb): resolución de entradas por
 * env, gates de irreversibilidad del spec y armado de los args del plan (`F5CloseTripPlan`).
 *
 * El runner CLI (`scripts/f5-driver-close-trip.ts`) usa `--dry-run` / `--confirm`; en un spec Playwright no hay flags
 * propios, así que el segundo gate es la variable `F5_APP_CLOSE_CONFIRM=1` (se evalúa con los mismos `Gates`).
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { envFlagGate, evaluateGates, type GateCheck, type GateResult } from '../core/Gates';
import type { F5CloseArgs } from './F5CloseTripPlan';

export type F5SpecInputs = {
	/** Carrier del nombre canónico del handoff (`F5_CARRIER`), o null. */
	carrier: string | null;
	/** Ruta explícita del handoff (`F5_HANDOFF_FILE`), o null. */
	handoffFile: string | null;
	/** Guard explícito del dispositivo (`F5_DEVICE`), o null. */
	device: string | null;
	/** Override del perfil de chofer (`DRIVER_PROFILE`), o null (se usa el del carrier). */
	profileOverride: string | null;
};

const clean = (v: string | undefined): string | null => (v?.trim() ? v.trim() : null);

export function readF5SpecInputs(env: Readonly<Record<string, string | undefined>>): F5SpecInputs {
	return {
		carrier: clean(env.F5_CARRIER),
		handoffFile: clean(env.F5_HANDOFF_FILE),
		device: clean(env.F5_DEVICE),
		profileOverride: clean(env.DRIVER_PROFILE)
	};
}

/** Los dos gates del cierre irreversible por spec: `F5_APP_CLOSE=1` + `F5_APP_CLOSE_CONFIRM=1`. */
export function f5SpecCloseGates(env: NodeJS.ProcessEnv): GateCheck[] {
	return [envFlagGate('F5_APP_CLOSE', env), envFlagGate('F5_APP_CLOSE_CONFIRM', env)];
}

export function evaluateF5SpecGates(env: NodeJS.ProcessEnv): GateResult {
	return evaluateGates(f5SpecCloseGates(env));
}

/** Args del plan (`buildF5ClosePlan`) para el spec: siempre `dryRun` en el armado; `confirm` refleja el segundo gate. */
export function buildF5SpecArgs(input: {
	inputs: F5SpecInputs;
	profileId: string;
	env: NodeJS.ProcessEnv;
	stepMeters?: number;
	intervalMs?: number;
}): F5CloseArgs {
	return {
		profile: input.profileId,
		...(input.inputs.carrier ? { carrier: input.inputs.carrier } : {}),
		...(input.inputs.handoffFile ? { handoff: input.inputs.handoffFile } : {}),
		...(input.inputs.device ? { device: input.inputs.device } : {}),
		dryRun: true,
		confirm: input.env.F5_APP_CLOSE_CONFIRM === '1',
		stepMeters: input.stepMeters ?? 30,
		intervalMs: input.intervalMs ?? 2_000
	};
}

const execFileAsync = promisify(execFile);

/** Ejecutor adb sobre `-s <udid>` (para `Gates.assertNoForeignMockGps` y liberar el mock). `ADB_PATH` opcional. */
export function adbFor(udid: string): (args: string[]) => Promise<string> {
	return args =>
		execFileAsync(process.env.ADB_PATH?.trim() || 'adb', ['-s', udid, ...args], { timeout: 15_000 }).then(r => r.stdout);
}
