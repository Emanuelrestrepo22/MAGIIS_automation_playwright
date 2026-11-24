/**
 * DRV-LOGIN — validar el login de la app Driver: formulario -> pre-home -> home con el control de disponibilidad.
 * Backlog P1 #2 de `docs/mobile/driver-app-flow-map.md` («spec de login con assertions»); reemplaza como
 * oráculo a `scripts/driver-login-smoke.ts` / `driver-relogin-and-home.ts` (que solo imprimen).
 *
 * QUÉ AFIRMA (todo contra el estado real de la app, no solo visibilidad):
 *   1. Cierre de sesión previo: el menú «Cerrar sesión» lleva a `/login` y el formulario queda visible.
 *   2. Login con las credenciales del perfil: sale de `/login`, atraviesa `/pre-home` (aceptar) y termina en
 *      `/navigator/home` (URL), sin volver a `/login`.
 *   3. En el home existe `#availability` visible y su etiqueta es «Disponible» o «No disponible» del locale
 *      (i18n, no solo «hay un botón»).
 *   4. Identidad: el chofer logueado es el esperado (nombre visible en el header, app en primer plano = la del
 *      ambiente, sin viaje en curso) — `DriverSessionPBO.ensureLoggedIn`, que NO vuelve a loguear.
 *
 * PLAN DE CORRIDA
 *   Comando:    npx playwright test tests/mobile/appium/driver/specs/driver-login.spec.ts --project=chromium --workers=1
 *   Dispositivo: emulador/teléfono con la app Driver instalada (paquete del ambiente, p. ej.
 *               com.magiis.app.test.driver 2.6.17 en TEST), Appium arriba (APPIUM_SERVER_URL).
 *   Claves de entorno (solo nombres; nunca se imprimen valores): APPIUM_SERVER_URL, ENV (test|uat), ANDROID_DRIVER_UDID
 *               o ANDROID_UDID y, según el perfil (DRIVER_PROFILE, default test-default): DRIVER_EMAIL, DRIVER_PASSWORD,
 *               DRIVER_DISPLAY_NAME. Opcional: APP_LOCALE (es|en|fr) si el idioma del dispositivo difiere del perfil,
 *               MOBILE_ENV_OVERLAY / ENV_FILE para cargar el archivo de entorno.
 *   Duración:   ~1,5-3 min (logout + login + pre-home «Cargando Servicios…» que puede tardar hasta ~40 s).
 *   Precondición: chofer SIN viaje en curso (con viaje abierto el spec aborta sin cerrar sesión: SessionBusyError);
 *               la app puede estar logueada o deslogueada.
 *   Efectos y restauración: la app deja la sesión INICIADA. Cerrar sesión pone al chofer «No disponible»; si al empezar
 *               estaba «Disponible» el spec lo vuelve a dejar «Disponible» en el `finally`. Seguro de re-ejecutar.
 *   Fuera de alcance: credenciales inválidas (no se prueba contra cuentas reales por riesgo de bloqueo), sesión
 *               vencida con popup (MG-001/002/003), recuperar contraseña.
 *   Xray: reutiliza el Test existente si hay (decisión D5); la key va en `TODO_TM_KEY_DRIVER_LOGIN`.
 */

import { test, expect } from '@playwright/test';
import type { AvailabilityState } from '../../screens/driver/HomeScreen';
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
import { getDriverAppConfig } from '../../config/appiumRuntime';

/** TODO(orquestador): reemplazar por la key TM del Test de login del chofer (reutilizar el existente si lo hay, D5). */
const TODO_TM_KEY_DRIVER_LOGIN = 'TODO_TM_KEY_DRIVER_LOGIN';

test.describe('App Driver · login', () => {
	test.describe.configure({ mode: 'serial', timeout: 300_000 });

	test(
		'DRV-LOGIN-validar-login-driver · credenciales válidas pasan por pre-home y llegan al home con disponibilidad',
		{
			annotation: xrayKeyAnnotations(TODO_TM_KEY_DRIVER_LOGIN),
			tag: ['@smoke', '@driver-app', '@appium']
		},
		async ({}, testInfo) => {
			test.skip(!process.env.APPIUM_SERVER_URL, 'Requiere APPIUM_SERVER_URL y el dispositivo conectado.');
			const config = getDriverAppConfig();
			test.skip(environmentSkipReason(config.environment) !== null, environmentSkipReason(config.environment) ?? '');
			const missing = missingProfileKeys(resolveDriverSpecProfile(process.env));
			test.skip(missing.length > 0, `Faltan claves de entorno del perfil del chofer: ${missing.join(', ')}.`);

			let ctx: DriverSpecContext | null = null;
			let initialAvailability: AvailabilityState = 'unknown';
			const observations: string[] = [];
			const snap = async (label: string): Promise<void> => {
				await ctx!.evidence.capture(label);
			};

			try {
				ctx = await openDriverSpec('driver-login');
				const { pbo, expectation } = ctx;
				const credentials = ctx.expectation.credentials!;

				await test.step('Precondición: estado de la sesión y disponibilidad inicial', async () => {
					const state = await pbo.sessionState();
					observations.push(`estado inicial: ${state.kind}`);
					if (state.kind === 'pre-home') await pbo.dismissPreHome().catch(() => undefined);
					if ((await pbo.sessionState()).kind === 'home') {
						initialAvailability = (await pbo.readAvailability()).state;
					}
					observations.push(`disponibilidad inicial: ${initialAvailability}`);
				});

				await test.step('Dado que la sesión está cerrada: «Cerrar sesión» lleva a /login con el formulario visible', async () => {
					const out = await pbo.ensureLoggedOut();
					observations.push(`logout necesario: ${out.loggedOutNow}`);
					const state = await pbo.sessionState();
					expect(state.kind, 'tras cerrar sesión la app debe estar en /login').toBe('login');
					expect(state.url).toMatch(/\/login/i);
					await snap('01-login-form');
				});

				await test.step('Cuando inicia sesión con las credenciales del perfil: atraviesa pre-home y llega al home', async () => {
					const outcome = await pbo.login(credentials, { timeoutMs: 90_000 });
					observations.push(`pre-home visto: ${outcome.sawPreHome}`);
					expect(outcome.sawPreHome, 'tras el login la app pasa por el overlay /pre-home').toBe(true);
					expect(outcome.homeUrl).toMatch(/\/navigator\/home/i);
					expect(outcome.homeUrl).not.toMatch(/\/login/i);
					await snap('02-home-tras-login');
				});

				await test.step('Entonces el home muestra #availability con una etiqueta de disponibilidad válida del locale', async () => {
					const availability = await pbo.waitUntilAvailabilityIdle(30_000);
					expect(availability.visible, '#availability debe estar visible en el home').toBe(true);
					expect(['available', 'notAvailable'], `etiqueta «${availability.label}» no reconocida para el locale ${ctx!.i18n.locale}`).toContain(
						availability.state
					);
					observations.push(`disponibilidad tras login: ${availability.state} («${availability.label}»)`);
					await snap('03-disponibilidad');
				});

				await test.step('Y el chofer logueado es el esperado, en la app del ambiente y sin viaje en curso', async () => {
					const identity = await pbo.ensureLoggedIn(expectation);
					expect(identity.appPackage).toBe(config.appPackage);
					expect(identity.driverDisplayName).toBe(expectation.driverDisplayName);
					const state = await pbo.sessionState();
					expect(state.kind, 'sigue en el home (no se reabrió el login)').toBe('home');
				});
			} finally {
				if (ctx) {
					await test.step('Limpieza: restaurar la disponibilidad inicial', async () => {
						try {
							const state = await ctx!.pbo.sessionState();
							if (state.kind === 'pre-home') await ctx!.pbo.dismissPreHome().catch(() => undefined);
							if ((await ctx!.pbo.sessionState()).kind === 'login') {
								// El spec falló a mitad: se deja la app logueada para que el siguiente run no dependa de esto.
								await ctx!.pbo.login(ctx!.expectation.credentials!, { timeoutMs: 90_000 });
								observations.push('limpieza: sesión reabierta tras un fallo');
							}
							if (initialAvailability === 'available') {
								await ctx!.pbo.waitUntilAvailabilityIdle(30_000);
								await ctx!.pbo.setAvailability('available');
								observations.push('limpieza: disponibilidad restaurada a «Disponible»');
							}
						} catch (error) {
							observations.push(`limpieza INCOMPLETA: ${error instanceof Error ? error.message : String(error)}`);
						}
					});
					await attachEvidence(testInfo, ctx.evidence.all(), ['02-home', '03-disponibilidad', '01-login']);
					const pending = isPendingXrayKey(TODO_TM_KEY_DRIVER_LOGIN) ? ' (key de Xray pendiente: sin acreditar)' : '';
					testInfo.annotations.push({
						type: 'xray_comment',
						description: [
							`Ejecución automatizada (Appium) · ${config.environment.toUpperCase()} · ${config.appPackage} en ${config.udid} · perfil ${ctx.profile.id} · locale ${ctx.i18n.locale}${pending}`,
							...observations
						]
							.join('\n')
							.slice(0, 1500)
					});
					await closeDriverSpec(ctx);
				}
			}
		}
	);
});
