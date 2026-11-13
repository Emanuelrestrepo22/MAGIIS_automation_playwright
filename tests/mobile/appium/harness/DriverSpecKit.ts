/**
 * DriverSpecKit — andamiaje común de los specs Playwright de la app Driver (sin lógica de negocio).
 * Arma sesión Appium, i18n del perfil, evidencia y `DriverSessionPBO` a partir del entorno, y concentra
 * las piezas puras (perfil, guardas de ambiente, key de Xray) para poder cubrirlas con unit sin dispositivo.
 *
 * Reglas: nunca imprime credenciales (solo nombres de clave); nunca corre contra PROD; las keys de Xray
 * pendientes (`TODO_TM_KEY_*`) NO se emiten como annotation `tms` (el reporter intentaría acreditar un Test
 * inexistente).
 */

import type { TestInfo } from '@playwright/test';
import { getDriverAppConfig, type MobileActorConfig, type MobileEnvironment } from '../config/appiumRuntime';
import { I18n } from '../core/I18n';
import { MobileSession } from '../core/MobileSession';
import type { Evidence } from '../core/Evidence';
import {
	checkDriverProfileEnv,
	getDriverProfile,
	readDriverPreflightExpectation,
	type DriverProfile
} from '../driver/DriverProfiles';
import type { DriverPreflightExpectation } from '../driver/DriverTripPreflight';
import { DriverSessionPBO } from '../pbo/DriverSessionPBO';
import type { ScreenshotRef } from '../helpers/screenEvidence';

// ---------------------------------------------------------------- piezas puras

/** Perfil del chofer del spec: `DRIVER_PROFILE` (default `test-default`). Perfil desconocido = error explícito. */
export function resolveDriverSpecProfile(env: Readonly<Record<string, string | undefined>>): DriverProfile {
	return getDriverProfile(env.DRIVER_PROFILE?.trim() || 'test-default');
}

/** Motivo para saltear el spec según el ambiente (null = permitido). La app Driver real nunca corre contra PROD. */
export function environmentSkipReason(environment: MobileEnvironment): string | null {
	return environment === 'prod' ? 'Los specs de la app Driver no corren contra PROD (ENV=prod).' : null;
}

const REAL_XRAY_KEY = /^[A-Z][A-Z0-9]+-\d+$/;

/**
 * Annotation `tms` para el reporter de Xray. Con una key real devuelve `[{ type: 'tms', description }]`; con un
 * placeholder (`TODO_TM_KEY_*`, vacío o con otro formato) devuelve `[]`: no se acredita nada hasta fijar la key.
 */
export function xrayKeyAnnotations(key: string): Array<{ type: string; description: string }> {
	return REAL_XRAY_KEY.test(key.trim()) ? [{ type: 'tms', description: key.trim() }] : [];
}

/** true si la constante todavía es un placeholder `TODO_TM_KEY_*` (para avisar en el comentario del run). */
export function isPendingXrayKey(key: string): boolean {
	return !REAL_XRAY_KEY.test(key.trim());
}

/** Nombres (no valores) de las claves de credenciales del perfil que faltan en el entorno. */
export function missingProfileKeys(profile: DriverProfile, env: NodeJS.ProcessEnv = process.env): string[] {
	return checkDriverProfileEnv(profile, env).missing;
}

/** Etiqueta de corrida única y ordenable: `<spec>-<yyyymmddThhmmss>`. */
export function newRunLabel(spec: string, now: Date = new Date()): string {
	const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, '');
	return `${spec}-${stamp}`;
}

// ---------------------------------------------------------------- contexto de spec

export type DriverSpecContext = {
	config: MobileActorConfig;
	profile: DriverProfile;
	session: MobileSession;
	i18n: I18n;
	evidence: Evidence;
	pbo: DriverSessionPBO;
	expectation: DriverPreflightExpectation;
	runLabel: string;
	log: (message: string) => void;
};

/** Abre sesión Appium y arma PBO + evidencia. El llamador es responsable de `closeDriverSpec`. */
export async function openDriverSpec(spec: string): Promise<DriverSpecContext> {
	const log = (m: string): void => console.log(`[${spec}] ${m}`);
	const config = getDriverAppConfig();
	const profile = resolveDriverSpecProfile(process.env);
	const i18n = I18n.forProfileWithEnv(profile.id, process.env);
	const expectation = readDriverPreflightExpectation(profile, config.appPackage ?? '');
	const session = new MobileSession(config, { log });
	await session.start();
	const runLabel = newRunLabel(spec);
	return {
		config,
		profile,
		session,
		i18n,
		evidence: session.evidence(runLabel),
		pbo: DriverSessionPBO.forSession(session, i18n, log),
		expectation,
		runLabel,
		log
	};
}

export async function closeDriverSpec(ctx: DriverSpecContext | null): Promise<void> {
	await ctx?.session.end().catch(() => undefined);
}

/**
 * Adjunta las capturas al test (el reporter de Xray toma máximo 3 PNG, en orden de adjunto): primero las
 * etiquetadas en `priority` (por substring de la etiqueta), después el resto.
 */
export async function attachEvidence(testInfo: TestInfo, shots: readonly ScreenshotRef[], priority: readonly string[] = []): Promise<void> {
	const rank = (s: ScreenshotRef): number => {
		const i = priority.findIndex(p => s.label.includes(p));
		return i === -1 ? priority.length : i;
	};
	const ordered = [...shots].sort((a, b) => rank(a) - rank(b));
	for (const shot of ordered) {
		await testInfo.attach(shot.label, { path: shot.relPath, contentType: 'image/png' });
	}
}
