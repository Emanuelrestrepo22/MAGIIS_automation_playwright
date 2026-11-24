/**
 * DRV-AVAIL — validar el toggle «Disponible» / «No disponible» de la app Driver, con ramas de error.
 * Backlog P1 #3 de `docs/mobile/driver-app-flow-map.md` («spec toggle con ramas: errores 400/428/409»).
 * Contexto: si el chofer no está «Disponible», la asignación del carrier falla con `DRIVER_IS_NOT_AVAILABLE`,
 * así que este control es precondición de todo el circuito de viajes.
 *
 * QUÉ AFIRMA
 *   1. Toggle exitoso: la etiqueta cambia al estado opuesto (i18n del locale), el control vuelve a habilitarse,
 *      la request de estado (`AVAILABILITY_ENDPOINT_PATTERN`) se observa con 2xx en el capture de red del
 *      WebView, y el estado PERSISTE tras cerrar y relanzar la app (la app lo restaura desde el backend).
 *   2. Ramas de error 400 / 428 / 409 (una por test): con una respuesta HTTP sintética inyectada en la request
 *      de estado (no toca el backend) el estado mostrado NO cambia, el control NO queda bloqueado (se libera
 *      dentro de 30 s) y la regla de inyección hizo match (si no, el endpoint supuesto es incorrecto y falla
 *      explícito). El modal de error se registra como observación (texto en vivo, soft-assert de que aparece).
 *
 * PLAN DE CORRIDA
 *   Comando:    npx playwright test tests/mobile/appium/driver/specs/driver-availability.spec.ts --project=chromium --workers=1
 *   Dispositivo: emulador/teléfono con la app Driver del ambiente (p. ej. com.magiis.app.test.driver 2.6.17 en TEST) y
 *               Appium arriba. UN chofer por dispositivo; sin otra sesión usando al mismo chofer.
 *   Claves de entorno (solo nombres): APPIUM_SERVER_URL, ENV (test|uat), ANDROID_DRIVER_UDID o ANDROID_UDID,
 *               DRIVER_PROFILE (default test-default) -> DRIVER_EMAIL, DRIVER_PASSWORD, DRIVER_DISPLAY_NAME;
 *               opcional APP_LOCALE (es|en|fr), MOBILE_ENV_OVERLAY / ENV_FILE.
 *   Duración:   ~3-6 min (el toggle ONLINE hace 2 HTTP secuenciales; relanzar la app + pre-home puede tardar ~40 s).
 *   Precondición: chofer logueado (si no, el spec inicia sesión con las credenciales del perfil) y SIN viaje en curso.
 *               Mientras el chofer está «Disponible» el dispatcher puede ofrecerle viajes: correr en horario de baja
 *               actividad o en un carrier de QA sin tráfico.
 *   Restauración: al terminar (`afterAll`, también si algún test falló) el chofer vuelve a su disponibilidad
 *               inicial, se limpian las reglas de inyección y se cierran los avisos abiertos.
 *   Fuera de alcance: gate de versión desactualizada (backlog P3 #12), cambio de estado con viaje asignado,
 *               verificación del estado en backend por API del carrier (requiere sesión del portal).
 *   Xray: reutiliza Tests existentes si los hay (D5); keys en las constantes `TODO_TM_KEY_*`.
 */

import { test, expect, type TestInfo } from '@playwright/test';
import { getDriverAppConfig } from '../../config/appiumRuntime';
import { Waits } from '../../core/Waits';
import {
	AVAILABILITY_ENDPOINT_PATTERN,
	AVAILABILITY_ERROR_BRANCHES,
	anySucceeded,
	availabilityRuleId,
	buildAvailabilityFaultRule,
	findAvailabilityRequests,
	summarizeRequests
} from '../../harness/AvailabilityFaults';
import {
	attachEvidence,
	closeDriverSpec,
	environmentSkipReason,
	isPendingXrayKey,
	missingProfileKeys,
	openDriverSpec,
	resolveDriverSpecProfile,
	xrayKeyAnnotations,
	type DriverSpecContext
} from '../../harness/DriverSpecKit';
import {
	clearWebViewFaultInjection,
	clearWebViewNetworkCapture,
	installWebViewFaultInjection,
	installWebViewNetworkCapture,
	readWebViewFaultInjectionState,
	readWebViewNetworkCapture
} from '../../helpers/webViewNetworkCapture';

/** TODO(orquestador): key TM del Test «toggle de disponibilidad» (reutilizar el existente si lo hay, D5). */
const TODO_TM_KEY_DRIVER_AVAILABILITY = 'TODO_TM_KEY_DRIVER_AVAILABILITY';
/** TODO(orquestador): key TM de las ramas de error (las 3 ramas la comparten; separar en 3 si ya existen 3 Tests). */
const TODO_TM_KEY_DRIVER_AVAILABILITY_ERRORS = 'TODO_TM_KEY_DRIVER_AVAILABILITY_ERRORS';

type Opposite = { available: 'notAvailable'; notAvailable: 'available' };
const OPPOSITE: Opposite = { available: 'notAvailable', notAvailable: 'available' };

let ctx: DriverSpecContext | null = null;
let initialState: 'available' | 'notAvailable' | null = null;

/** Guardas de entorno comunes; saltea (no falla) si faltan prerequisitos. */
function guard(): void {
	test.skip(!process.env.APPIUM_SERVER_URL, 'Requiere APPIUM_SERVER_URL y el dispositivo conectado.');
	const reason = environmentSkipReason(getDriverAppConfig().environment);
	test.skip(reason !== null, reason ?? '');
	const missing = missingProfileKeys(resolveDriverSpecProfile(process.env));
	test.skip(missing.length > 0, `Faltan claves de entorno del perfil del chofer: ${missing.join(', ')}.`);
}

/** Abre la sesión en el primer test que la necesita y fija la disponibilidad inicial (a restaurar al final). */
async function homeReady(): Promise<DriverSpecContext> {
	if (!ctx) ctx = await openDriverSpec('driver-availability');
	const snapshot = await ctx.pbo.reachHome(ctx.expectation);
	expect(['available', 'notAvailable'], `etiqueta «${snapshot.label}» no reconocida para el locale ${ctx.i18n.locale}`).toContain(
		snapshot.state
	);
	if (initialState === null) initialState = snapshot.state as 'available' | 'notAvailable';
	return ctx;
}

async function attachShotsSince(testInfo: TestInfo, from: number, priority: string[]): Promise<void> {
	if (ctx) await attachEvidence(testInfo, ctx.evidence.all().slice(from), priority);
}

function comment(c: DriverSpecContext, lines: string[], key: string): string {
	const pending = isPendingXrayKey(key) ? ' (key de Xray pendiente: sin acreditar)' : '';
	return [
		`Ejecución automatizada (Appium) · ${c.config.environment.toUpperCase()} · ${c.config.appPackage} en ${c.config.udid} · perfil ${c.profile.id} · locale ${c.i18n.locale}${pending}`,
		...lines
	]
		.join('\n')
		.slice(0, 1500);
}

test.describe('App Driver · disponibilidad', () => {
	test.describe.configure({ mode: 'serial', timeout: 360_000 });

	test.afterAll(async () => {
		if (!ctx) return;
		try {
			const driver = ctx.session.driver;
			await clearWebViewFaultInjection(driver).catch(() => undefined);
			await ctx.pbo.acknowledgeAlert().catch(() => undefined);
			if (initialState) {
				await ctx.pbo.reachHome(ctx.expectation);
				await ctx.pbo.setAvailability(initialState);
				ctx.log(`limpieza: disponibilidad restaurada a «${initialState}».`);
			}
		} catch (error) {
			ctx.log(`limpieza INCOMPLETA (revisar el chofer a mano): ${error instanceof Error ? error.message : String(error)}`);
		} finally {
			await closeDriverSpec(ctx);
			ctx = null;
		}
	});

	test(
		'DRV-AVAIL-validar-toggle-disponibilidad · el cambio se refleja en la etiqueta, llega al backend y persiste al relanzar la app',
		{
			annotation: xrayKeyAnnotations(TODO_TM_KEY_DRIVER_AVAILABILITY),
			tag: ['@smoke', '@driver-app', '@appium']
		},
		async ({}, testInfo) => {
			guard();
			const c = await homeReady();
			const from = c.evidence.all().length;
			const driver = c.session.driver;
			const initial = initialState!;
			const target = OPPOSITE[initial];
			const lines: string[] = [`estado inicial: ${initial}`];

			await test.step(`Dado el chofer «${initial}» en el home, con el capture de red del WebView activo`, async () => {
				await installWebViewNetworkCapture(driver);
				await clearWebViewNetworkCapture(driver);
				await c.evidence.capture(`01-inicial-${initial}`);
			});

			await test.step(`Cuando toca el control de disponibilidad: la etiqueta pasa a «${target}» y el control se libera`, async () => {
				const out = await c.pbo.toggleAvailability({ timeoutMs: 60_000 });
				lines.push(`toggle: «${out.labelBefore}» -> «${out.labelAfter}» (cambió=${out.changed}, liberado=${out.released})`);
				await c.evidence.capture(`02-tras-toggle-${out.after}`);
				expect(out.changed, 'la etiqueta debe cambiar al estado opuesto').toBe(true);
				expect(out.after).toBe(target);
				expect(out.released, 'el control debe quedar habilitado (no bloqueado)').toBe(true);
				expect(c.i18n.matches(out.labelAfter, target === 'available' ? 'driver.home.available' : 'driver.home.notAvailable')).toBe(true);
			});

			await test.step('Entonces la request de estado se observó en el WebView con 2xx (confirma el endpoint supuesto)', async () => {
				const dump = await readWebViewNetworkCapture(driver);
				const hits = findAvailabilityRequests(dump.entries);
				lines.push(`requests «${AVAILABILITY_ENDPOINT_PATTERN}»: ${hits.length} (2xx=${anySucceeded(hits)})`);
				expect(
					hits.length,
					`ninguna request contiene «${AVAILABILITY_ENDPOINT_PATTERN}»; el endpoint supuesto es incorrecto. Vistas: ${summarizeRequests(dump.entries).join(' | ')}`
				).toBeGreaterThan(0);
				expect(anySucceeded(hits), 'la request de estado debe terminar con 2xx').toBe(true);
			});

			await test.step('Y al cerrar y relanzar la app el estado persiste (la app lo restaura desde el backend)', async () => {
				const pkg = c.config.appPackage!;
				await driver.terminateApp(pkg);
				await driver.activateApp(pkg);
				const back = await c.pbo.reachHome(c.expectation, { timeoutMs: 120_000 });
				lines.push(`tras relanzar: «${back.label}» (${back.state})`);
				await c.evidence.capture(`03-tras-relanzar-${back.state}`);
				expect(back.state, 'el estado debe persistir tras relanzar la app').toBe(target);
			});

			await test.step(`Limpieza: volver a «${initial}»`, async () => {
				const restored = await c.pbo.setAvailability(initial, { timeoutMs: 60_000 });
				const now = await c.pbo.readAvailability();
				lines.push(`restaurado: ${restored ? 'sí' : 'ya estaba'} -> ${now.state}`);
				await c.evidence.capture(`04-restaurado-${now.state}`);
				expect(now.state).toBe(initial);
			});

			await attachShotsSince(testInfo, from, ['02-tras-toggle', '03-tras-relanzar', '01-inicial']);
			testInfo.annotations.push({ type: 'xray_comment', description: comment(c, lines, TODO_TM_KEY_DRIVER_AVAILABILITY) });
		}
	);

	for (const branch of AVAILABILITY_ERROR_BRANCHES) {
		test(
			`DRV-AVAIL-validar-error-http-${branch.status} · un error ${branch.status} (${branch.meaning}) no cambia el estado y no deja el control bloqueado`,
			{
				annotation: xrayKeyAnnotations(TODO_TM_KEY_DRIVER_AVAILABILITY_ERRORS),
				tag: ['@regression', '@driver-app', '@appium', '@fault-injection']
			},
			async ({}, testInfo) => {
				guard();
				const c = await homeReady();
				const from = c.evidence.all().length;
				const driver = c.session.driver;
				const ruleId = availabilityRuleId(branch.status);
				const lines: string[] = [];
				let before: 'available' | 'notAvailable' = initialState!;

				try {
					await test.step('Dado el chofer en el home con el control habilitado y una falla HTTP armada para la request de estado', async () => {
						await c.pbo.acknowledgeAlert().catch(() => undefined);
						const idle = await c.pbo.waitUntilAvailabilityIdle(30_000);
						before = idle.state as 'available' | 'notAvailable';
						lines.push(`estado antes: ${before}; falla inyectada: HTTP ${branch.status} sobre «${AVAILABILITY_ENDPOINT_PATTERN}» (1 vez)`);
						await installWebViewFaultInjection(driver, [buildAvailabilityFaultRule(branch.status)]);
						await c.evidence.capture(`01-antes-${before}`);
					});

					await test.step('Cuando toca el control: la regla hace match (el endpoint supuesto es el real)', async () => {
						await c.pbo.tapAvailability();
						const matched = await Waits.tryUntil(
							async () => {
								const state = await readWebViewFaultInjectionState(driver);
								return (state.rules.find(r => r.id === ruleId)?.hitsSinceInstall ?? 0) >= 1;
							},
							{ timeout: 20_000, label: `regla ${ruleId} con al menos un match` }
						);
						const seen = summarizeRequests((await readWebViewNetworkCapture(driver)).entries);
						expect(
							matched,
							`la regla ${ruleId} no hizo match con ninguna request: el patrón «${AVAILABILITY_ENDPOINT_PATTERN}» no es el endpoint real. Vistas: ${seen.join(' | ')}`
						).toBeTruthy();
					});

					await test.step('Entonces la app muestra el aviso de error (observación) y lo cierra', async () => {
						const alert = await Waits.tryUntil(
							async () => {
								const a = await c.pbo.readAlert();
								return a.shown ? a : false;
							},
							{ timeout: 10_000, label: 'aviso de error visible' }
						);
						lines.push(alert ? `aviso observado: «${alert.text}»` : 'aviso observado: ninguno en 10 s');
						await c.evidence.capture(`02-error-${branch.status}-${alert ? 'con-aviso' : 'sin-aviso'}`);
						expect.soft(alert !== null, `se esperaba un modal de error para HTTP ${branch.status} (flujo documentado: errores -> modales)`).toBe(true);
						if (alert) await c.pbo.acknowledgeAlert();
					});

					await test.step(`Y el estado sigue «${before}» y el control se libera (no queda bloqueado)`, async () => {
						let released = true;
						let idle = null as Awaited<ReturnType<typeof c.pbo.readAvailability>> | null;
						try {
							idle = await c.pbo.waitUntilAvailabilityIdle(30_000);
						} catch {
							released = false;
							idle = await c.pbo.readAvailability();
						}
						lines.push(`estado después: ${idle.state} («${idle.label}»), control liberado: ${released}`);
						await c.evidence.capture(`03-despues-${idle.state}`);
						expect(released, 'el control no debe quedar deshabilitado tras un error (riesgo de botón muerto)').toBe(true);
						expect(idle.state, 'un cambio rechazado no debe cambiar el estado mostrado').toBe(before);
					});
				} finally {
					await clearWebViewFaultInjection(driver).catch(() => undefined);
					await c.pbo.acknowledgeAlert().catch(() => undefined);
					await attachShotsSince(testInfo, from, ['02-error', '03-despues', '01-antes']);
					testInfo.annotations.push({
						type: 'xray_comment',
						description: comment(c, lines, TODO_TM_KEY_DRIVER_AVAILABILITY_ERRORS)
					});
				}
			}
		);
	}
});
