/**
 * F5 — cierre de un viaje ya asignado desde la app Driver REAL (`F5AppCloseFlow`), como spec Playwright.
 * Migra a assertions el runner `scripts/f5-driver-close-trip.ts` (W5b). Ese runner sigue siendo el camino operativo
 * del orquestador; este spec lo cubre por capas, de menos a más riesgo:
 *
 *   1. GATES (sin dispositivo): `F5AppCloseFlow` con PBOs fake y `confirmed:false` no acepta, inicia ni cierra nada;
 *      los gates de irreversibilidad (`F5_APP_CLOSE=1` + `F5_APP_CLOSE_CONFIRM=1`) están cerrados por defecto.
 *   2. PLAN (sin dispositivo, solo lectura): con un handoff `prepared` (`F5_CARRIER` o `F5_HANDOFF_FILE`) el plan
 *      (`buildF5ClosePlan`: ambiente TEST, paquete, UDID, perfil, ruta GPS) no tiene bloqueos.
 *   3. SESIÓN LISTA (dispositivo, solo lectura): `F5AppCloseFlow.forSession(..., { goOnline:false })` con
 *      `confirmed:false` verifica login + identidad + que no haya viaje en curso, devuelve `not-confirmed` y no cambia la
 *      disponibilidad ni sale del home.
 *   4. CIERRE REAL (dispositivo, IRREVERSIBLE): acepta, inicia, recorre la ruta GPS, finaliza y cierra UN viaje permanente
 *      en TEST. Solo corre con `F5_APP_CLOSE=1` y `F5_APP_CLOSE_CONFIRM=1`; sin ambos queda en skip.
 *
 * XRAY. Este spec NO lleva key: el cierre por app se acredita a TM-1655 solo a través de la verificación en Carrier V2
 * (la app cierra, el portal verifica el resultado); esta capa no es el oráculo de ese Test. Sin annotation `tms` ni key en
 * el título, el xray-reporter lo cuenta como «unmapped» y no emite run. Se etiqueta `@no-xray` (convención de este spec;
 * el repo no define otra).
 *
 * PLAN DE CORRIDA
 *   Capas 1-2 (sin dispositivo):
 *     F5_CARRIER=<id> ENV=test npx playwright test tests/mobile/appium/driver/specs/driver-f5-app-close.spec.ts --project=chromium --workers=1
 *   Capas 1-3 (con dispositivo): agregar APPIUM_SERVER_URL, ANDROID_DRIVER_UDID o ANDROID_UDID, F5_DEVICE=<udid> (guard
 *     explícito, debe coincidir con el UDID y con handoff.app.udid) y las credenciales del perfil por clave:
 *     DRIVER_EMAIL / DRIVER_PASSWORD / DRIVER_DISPLAY_NAME (test-default), *_FR (fr-1901) o *_MP (test-mp); DRIVER_PROFILE
 *     fuerza el perfil (default: el del carrier en data/carriers.ts). Opcionales: APP_LOCALE, ENV_FILE / MOBILE_ENV_OVERLAY.
 *   Capa 4: además F5_APP_CLOSE=1 y F5_APP_CLOSE_CONFIRM=1, handoff `prepared` generado por W5a, `adb` en PATH (o ADB_PATH)
 *     y SIN mock GPS de otra sesión. Una corrida = un viaje; sin reintentos (el handoff queda `closed` o `failed`).
 *   Duración: capas 1-2 < 10 s; capa 3 ~1-2 min; capa 4 ~5-12 min (ruta GPS a 30 m / 2 s por punto).
 *   Precondición: ambiente TEST con la app `com.magiis.app.test.driver`; capa 4: el viaje del handoff ya asignado al chofer.
 *   Restauración: capas 1-3 no dejan efectos (la capa 3 solo inicia sesión si estaba deslogueada). Capa 4: libera el mock
 *     GPS en `finally`; el viaje cerrado NO se revierte.
 */

import { test, expect } from '@playwright/test';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { getDriverAppConfig } from '../../config/appiumRuntime';
import { f5AppHandoffPath, readF5AppHandoff, writeF5AppHandoff, type F5AppHandoff } from '../../contracts/f5AppHandoff';
import { assertNoForeignMockGps, evaluateGates, irreversibleCloseGates } from '../../core/Gates';
import { I18n } from '../../core/I18n';
import { getCarrier, loadCarrierRoute, resolveDriverProfileId, type CarrierProfile } from '../../data/carriers';
import { getDriverProfile, readDriverPreflightExpectation, type DriverProfile } from '../DriverProfiles';
import { F5AppCloseFlow, applyF5CloseResult, type F5AppCloseDeps, type F5AppCloseInput } from '../../flows/F5AppCloseFlow';
import { buildF5ClosePlan, formatF5ClosePlan, type F5ClosePlan } from '../../harness/F5CloseTripPlan';
import { adbFor, buildF5SpecArgs, evaluateF5SpecGates, readF5SpecInputs } from '../../harness/F5SpecSupport';
import { attachEvidence, environmentSkipReason, missingProfileKeys, newRunLabel } from '../../harness/DriverSpecKit';
import { MobileSession } from '../../core/MobileSession';
import { DriverSessionPBO } from '../../pbo/DriverSessionPBO';
import type { LatLng } from '../../gps/GpsRouteFeeder';

const TAGS = ['@driver-app', '@appium', '@no-xray'];

/** Carrier + perfil + ruta del spec a partir del env (sin tocar nada). Lanza con mensaje accionable si no se puede resolver. */
function resolveCarrierAndProfile(): { carrier: CarrierProfile; profile: DriverProfile; route: LatLng[] } {
	const inputs = readF5SpecInputs(process.env);
	const config = getDriverAppConfig();
	let carrier: CarrierProfile;
	if (inputs.handoffFile) carrier = getCarrier(readF5AppHandoff(path.resolve(inputs.handoffFile)).carrierId);
	else if (inputs.carrier && Number.isInteger(Number(inputs.carrier))) carrier = getCarrier(Number(inputs.carrier));
	else throw new Error('Definir F5_CARRIER=<id numérico> o F5_HANDOFF_FILE=<archivo>.');
	const profile = getDriverProfile(inputs.profileOverride ?? resolveDriverProfileId(carrier, config.environment));
	return { carrier, profile, route: loadCarrierRoute(carrier) };
}

/** Handoff + plan (solo lectura). `null` si no hay handoff en disco (el test se saltea). */
function resolvePlan(): { handoff: F5AppHandoff; handoffFile: string; plan: F5ClosePlan; carrier: CarrierProfile; profile: DriverProfile; route: LatLng[] } | null {
	const inputs = readF5SpecInputs(process.env);
	const config = getDriverAppConfig();
	const { carrier, profile, route } = resolveCarrierAndProfile();
	const handoffFile = inputs.handoffFile
		? path.resolve(inputs.handoffFile)
		: f5AppHandoffPath(config.environment, inputs.carrier ?? carrier.carrierId);
	if (!existsSync(handoffFile)) return null;
	const handoff = readF5AppHandoff(handoffFile);
	const plan = buildF5ClosePlan({
		args: buildF5SpecArgs({ inputs, profileId: profile.id, env: process.env }),
		profile,
		handoff,
		route,
		runtime: { environment: config.environment, appPackage: config.appPackage, udid: config.udid },
		env: process.env
	});
	return { handoff, handoffFile, plan, carrier, profile, route };
}

function deviceGuard(): void {
	test.skip(!process.env.APPIUM_SERVER_URL, 'Requiere APPIUM_SERVER_URL y el dispositivo conectado.');
	const reason = environmentSkipReason(getDriverAppConfig().environment);
	test.skip(reason !== null, reason ?? '');
}

test.describe('F5 · cierre de viaje desde la app Driver', () => {
	test.describe.configure({ mode: 'serial', timeout: 900_000 });

	test(
		'F5-APP-gates · sin confirmación el flow no acepta ni cierra nada y los gates están cerrados por defecto',
		{ tag: [...TAGS, '@smoke'] },
		async () => {
			await test.step('Dado el entorno sin F5_APP_CLOSE ni F5_APP_CLOSE_CONFIRM: ambos gates cerrados', async () => {
				const gates = evaluateF5SpecGates({});
				expect(gates.open).toBe(false);
				expect(gates.missing).toEqual(['F5_APP_CLOSE=1', 'F5_APP_CLOSE_CONFIRM=1']);
				// el gate del runner CLI (`--confirm`) sigue cerrado sin la bandera
				expect(evaluateGates(irreversibleCloseGates({ confirm: false }, {})).open).toBe(false);
			});

			await test.step('Cuando el flow corre con confirmed:false (PBOs fake): solo sesión; nunca acepta, inicia, finaliza ni cierra', async () => {
				const calls: string[] = [];
				const never = (name: string) => async (): Promise<never> => {
					calls.push(name);
					throw new Error(`${name} no debe invocarse sin confirmación`);
				};
				const deps: F5AppCloseDeps = {
					session: { startSession: async () => (calls.push('session'), { driverDisplayName: 'x', appPackage: 'p', online: true }) },
					offer: { peekTravelId: never('peek') },
					trip: { acceptAssignedTrip: never('accept'), startTrip: never('start'), finishTrip: never('finish'), closeTrip: never('close') },
					gps: { driveRoute: never('gps') },
					evidence: { checkpoint: never('evidence') },
					log: () => undefined
				};
				const result = await new F5AppCloseFlow(deps).run({
					carrier: getCarrier(1901),
					travelId: 1,
					expectation: { appPackage: 'p', driverDisplayName: 'x' },
					route: [
						{ lat: 0, lng: 0 },
						{ lat: 0, lng: 0.001 }
					],
					confirmed: false
				});
				expect(result.status).toBe('not-confirmed');
				expect(calls).toEqual(['session']);
			});
		}
	);

	test(
		'F5-APP-plan · el handoff preparado, el perfil y la ruta GPS no tienen bloqueos para cerrar',
		{ tag: [...TAGS, '@smoke'] },
		async ({}, testInfo) => {
			test.skip(!process.env.APPIUM_SERVER_URL, 'Requiere APPIUM_SERVER_URL (la config de runtime resuelve paquete y UDID).');
			test.skip(
				!process.env.F5_CARRIER && !process.env.F5_HANDOFF_FILE,
				'Requiere F5_CARRIER=<id> o F5_HANDOFF_FILE=<archivo> con un handoff `prepared` (lo genera W5a).'
			);
			const resolved = resolvePlan();
			test.skip(resolved === null, 'No existe el handoff en evidence/<env>/f5-app-handoff-<carrier>.json (lo genera W5a).');
			const { plan, handoff } = resolved!;
			const lines = formatF5ClosePlan(plan);
			await testInfo.attach('plan-f5', { body: lines.join('\n'), contentType: 'text/plain' });

			await test.step('El handoff está preparado (sin cierre previo, sin fallo) y el plan no tiene bloqueos', async () => {
				expect(handoff.status).toBe('prepared');
				expect(plan.blockers, `bloqueos del plan:\n${plan.blockers.join('\n')}`).toEqual([]);
			});
			await test.step('El plan coincide con el viaje, el dispositivo y la ruta del handoff', async () => {
				expect(plan.travelId).toBe(handoff.travelId);
				expect(plan.udid).toBe(handoff.app.udid);
				expect(plan.appPackage).toBe(handoff.app.package);
				expect(plan.route.pointsTotal).toBeGreaterThanOrEqual(2);
				expect(plan.route.theoreticalMeters).toBeGreaterThan(0);
				expect(plan.missingEnvKeys, 'faltan claves de entorno del perfil (nombres)').toEqual([]);
			});
		}
	);

	test(
		'F5-APP-sesion-lista · con confirmed=false verifica login e identidad y no toca el viaje ni la disponibilidad',
		{ tag: [...TAGS, '@smoke'] },
		async ({}, testInfo) => {
			deviceGuard();
			test.skip(!process.env.F5_CARRIER && !process.env.F5_HANDOFF_FILE, 'Requiere F5_CARRIER=<id> o F5_HANDOFF_FILE=<archivo>.');
			const { carrier, profile, route } = resolveCarrierAndProfile();
			const missing = missingProfileKeys(profile);
			test.skip(missing.length > 0, `Faltan claves de entorno del perfil ${profile.id}: ${missing.join(', ')}.`);

			const config = getDriverAppConfig();
			const inputs = readF5SpecInputs(process.env);
			test.skip(!inputs.device || inputs.device !== config.udid, 'Requiere F5_DEVICE=<udid> igual al UDID del entorno (guard explícito).');

			const log = (m: string): void => console.log(`[f5-spec] ${m}`);
			const session = new MobileSession(config, { log });
			try {
				await session.start();
				const i18n = I18n.forProfileWithEnv(profile.id, process.env);
				const evidence = session.evidence(newRunLabel('driver-f5-sesion-lista'));
				const pbo = DriverSessionPBO.forSession(session, i18n, log);
				const flow = F5AppCloseFlow.forSession(session, i18n, evidence, log, { goOnline: false });
				const expectation = readDriverPreflightExpectation(profile, config.appPackage ?? '');

				const before = await test.step('Antes: estado de la sesión y de la disponibilidad (solo lectura)', async () => {
					const state = await pbo.sessionState();
					const availability = state.kind === 'home' ? await pbo.readAvailability() : null;
					await evidence.capture('01-antes');
					return { state, availability };
				});

				const input: F5AppCloseInput = { carrier, travelId: null, expectation, route, confirmed: false };
				const result = await test.step('Cuando el flow corre con confirmed=false', async () => flow.run(input));

				await test.step('Entonces devuelve not-confirmed tras verificar la sesión y no ejecuta ningún paso del viaje', async () => {
					expect(result.status, result.status === 'failed' ? `falló en «${result.stage}»: ${result.message}` : '').toBe('not-confirmed');
					if (result.status === 'not-confirmed') expect(result.steps).toEqual(['session.startSession']);
				});

				await test.step('Y la app sigue en el home, sin viaje, con la misma disponibilidad que antes', async () => {
					const after = await pbo.sessionState();
					await evidence.capture('02-despues');
					expect(after.kind, `la app debe estar en el home (URL ${after.url})`).toBe('home');
					if (before.availability) {
						const availability = await pbo.readAvailability();
						expect(availability.state, 'la verificación de solo lectura no debe cambiar la disponibilidad').toBe(before.availability.state);
					}
				});
				await attachEvidence(testInfo, evidence.all(), ['02-despues', '01-antes']);
			} finally {
				await session.end().catch(() => undefined);
			}
		}
	);

	test(
		'F5-APP-cierre-por-app · cierra un viaje asignado desde la app: acepta, inicia, recorre la ruta, finaliza y cierra (IRREVERSIBLE)',
		{ tag: [...TAGS, '@e2e-hybrid', '@irreversible'] },
		async ({}, testInfo) => {
			const gates = evaluateF5SpecGates(process.env);
			test.skip(!gates.open, `Cierre irreversible: faltan ${gates.missing.join(' y ')}. No se hizo nada.`);
			deviceGuard();
			test.skip(!process.env.F5_CARRIER && !process.env.F5_HANDOFF_FILE, 'Requiere F5_CARRIER=<id> o F5_HANDOFF_FILE=<archivo>.');
			const resolved = resolvePlan();
			expect(resolved, 'No existe el handoff `prepared` (lo genera W5a); no hay viaje que cerrar.').not.toBeNull();
			const { handoff, handoffFile, plan, carrier, profile, route } = resolved!;
			expect(plan.blockers, `bloqueos del plan:\n${plan.blockers.join('\n')}`).toEqual([]);

			const config = getDriverAppConfig();
			const udid = plan.udid;
			await assertNoForeignMockGps(adbFor(udid));

			const log = (m: string): void => console.log(`[f5-spec] ${m}`);
			const session = new MobileSession(config, { log });
			const evidence = session.evidence(`f5-app-close-${handoff.carrierId}-${handoff.travelId}`);
			let result: Awaited<ReturnType<F5AppCloseFlow['run']>>;
			try {
				await session.start();
				const i18n = I18n.forProfileWithEnv(profile.id, process.env);
				const flow = F5AppCloseFlow.forSession(session, i18n, evidence, log);
				result = await flow.run({
					carrier,
					travelId: handoff.travelId,
					travelCode: handoff.code,
					expectation: readDriverPreflightExpectation(profile, plan.appPackage, handoff.travelId),
					route,
					gps: { stepMeters: 30, intervalMs: 2_000 },
					confirmed: true
				});
			} finally {
				await session.end().catch(() => undefined);
				// El mock lo inició esta corrida (el guard garantizó que no había otro): se libera.
				await adbFor(udid)(['shell', 'am', 'stopservice', 'io.appium.settings/.LocationService']).catch(() =>
					log('no se pudo liberar el mock GPS: adb -s <udid> shell am stopservice io.appium.settings/.LocationService')
				);
			}

			// El handoff se actualiza SIEMPRE (cerrado o fallido tras aceptar): es el contrato con W5a.
			const outcome = applyF5CloseResult(handoff, result, new Date().toISOString());
			if (outcome !== handoff) writeF5AppHandoff(handoffFile, outcome);
			await attachEvidence(testInfo, evidence.all(), ['closed', 'resume', 'in-progress', 'confirm']);

			await test.step('El flow terminó en «closed» (si falló, el mensaje trae etapa y causa)', async () => {
				expect(result.status, result.status === 'failed' ? result.message : '').toBe('closed');
			});
			if (result.status !== 'closed') return;
			const closure = result.closure;
			await test.step('El cierre trae lo medido por la app: km GPS, total interpretable y los 4 checkpoints', async () => {
				expect(closure.measured.km).toBeGreaterThan(0);
				expect(closure.measured.routeKm).toBeGreaterThan(0);
				expect(closure.result.totalAmount, `monto «${closure.result.totalAmountText}» no interpretable`).not.toBeNull();
				expect(closure.result.checkpoints.map(c => c.stage)).toEqual(['confirm', 'in-progress', 'resume', 'closed']);
			});
			await test.step('El handoff quedó cerrado y válido para que W5a arme el lote de rendición', async () => {
				expect(outcome.status).toBe('closed');
				expect(readF5AppHandoff(handoffFile).status).toBe('closed');
			});
		}
	);
});
