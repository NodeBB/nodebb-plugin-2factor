'use strict';

define('forum/account/2factor', ['api', 'alerts', 'modals', 'benchpress'], function (api, alerts, modals, benchpress) {
	const Settings = {};

	Settings.init = function () {
		document.querySelector('#content .list-group').addEventListener('click', (e) => {
			if (!e.target.closest('[data-action]') || Array.from(e.target.classList).includes('text-muted')) {
				return;
			}

			const action = e.target.getAttribute('data-action');
			Settings[action].call(e.target);
		});

		// Render device list if WebAuthn is enabled
		if (ajaxify.data.hasAuthn) {
			Settings.renderDevicesList();
		}
	};

	Settings.setupTotp = function () {
		Settings.withPassword((password) => Settings.requestTotpRegistration(password));
	};

	Settings.requestTotpRegistration = async function (password) {
		let data;
		try {
			data = await api.get('/plugins/2factor/totp/register');
		} catch (e) {
			return alerts.error(e);
		}

		const message = await benchpress.render('partials/2factor/generate', data);
		const size = 'lg';

		const modal = await modals.dialog({ title: '[[2factor:generate.title]]', message, size });
		const formEl = modal.find('form');
		const confirmEl = modal.find('button[data-action="confirm"]');
		const codeEl = modal.find('.2fa-confirm');

		confirmEl.on('click', function () {
			Settings.verifyTotp(data.key, codeEl.val().replace(/\s/g, ''), modal, password);
		});

		formEl.on('submit', function (e) {
			e.preventDefault();
			Settings.verifyTotp(data.key, codeEl.val().replace(/\s/g, ''), modal, password);
		});

		modal.on('shown.bs.modal', function () {
			codeEl.focus();
		});
	};

	// Prompt for the account password before a destructive 2FA action.
	// SSO-only users have no local password, so the challenge is skipped.
	Settings.withPassword = function (onPassword) {
		if (!config['2factor'] || !config['2factor'].hasPassword) {
			return onPassword();
		}
		modals.promptPassword({
			title: '[[2factor:user.manage.confirmPassword]]',
		}).then((password) => {
			if (!password || !password.trim()) {
				return; // user cancelled
			}
			onPassword(password);
		});
	};

	Settings.disableTotp = () => {
		modals.confirm('[[2factor:user.manage.disableTotp]]', function (confirm) {
			if (confirm) {
				Settings.withPassword((password) => {
					api.del('/plugins/2factor/totp', { password }).then(ajaxify.refresh).catch(alerts.error);
				});
			}
		});
	};

	Settings.getAuthnDevices = async () => {
		try {
			const response = await api.get('/plugins/2factor/authn/devices');
			return response.devices || [];
		} catch (e) {
			alerts.error(e);
			return [];
		}
	};

	Settings.renderDevicesList = async () => {
		const devices = await Settings.getAuthnDevices();
		app.parseAndTranslate('partials/2factor/deviceList', { devices }, (html) => {
			const itemEl = document.querySelector('[data-action="setupAuthn"]').closest('.list-group-item');
			const container = itemEl.querySelector('.device-list-container');
			if (container) {
				$(container).html(html);
			}
			// Attach event listeners for rename/remove
			document.querySelectorAll('.device-rename').forEach(btn => {
				btn.addEventListener('click', (e) => {
					const deviceId = e.target.closest('.device-rename').getAttribute('data-device-id');
					Settings.renameDevice(deviceId);
				});
			});
			document.querySelectorAll('.device-remove').forEach(btn => {
				btn.addEventListener('click', (e) => {
					const deviceId = e.target.closest('.device-remove').getAttribute('data-device-id');
					Settings.removeDevice(deviceId);
				});
			});
		});
	};

	Settings.renameDevice = (deviceId) => {
		modals.prompt('[[2factor:authn.rename.prompt]]', function (result) {
			if (result && result.trim()) {
				api.patch('/plugins/2factor/authn/device', { id: deviceId, name: result.trim() })
					.then(() => {
						alerts.success('[[2factor:authn.renamed]]');
						Settings.renderDevicesList();
					})
					.catch(alerts.error);
			}
		});
	};

	Settings.removeDevice = (deviceId) => {
		modals.confirm('[[2factor:authn.remove.confirm]]', function (confirm) {
			if (confirm) {
				Settings.withPassword((password) => {
					api.del(`/plugins/2factor/authn/device/${deviceId}`, { password })
						.then(() => {
							alerts.success('[[2factor:authn.removed]]');
							Settings.renderDevicesList();
						})
						.catch(alerts.error);
				});
			}
		});
	};

	Settings.disableAuthn = () => {
		modals.confirm('[[2factor:user.manage.disableAuthn]]', function (confirm) {
			if (confirm) {
				Settings.withPassword((password) => {
					api.del('/plugins/2factor/authn', { password }).then(ajaxify.refresh).catch(alerts.error);
				});
			}
		});
	};

	// Decode base64url strings to Uint8Array for WebAuthn API
	function base64urlToUint8Array(str) {
		const base64 = str.replace(/-/g, '+').replace(/_/g, '/');
		const pad = base64.length % 4 ? '='.repeat(4 - (base64.length % 4)) : '';
		const binary = atob(base64 + pad);
		return Uint8Array.from(binary, c => c.charCodeAt(0));
	}

	// Encode ArrayBuffer/Uint8Array to base64url for JSON transmission
	function arrayBufferToBase64url(buffer) {
		const bytes = new Uint8Array(buffer);
		let binary = '';
		bytes.forEach(b => { binary += String.fromCharCode(b); });
		const base64 = btoa(binary);
		return base64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
	}

	Settings.setupAuthn = function () {
		const self = this;
		Settings.withPassword((password) => {
			self.classList.add('text-muted');
			modals.prompt('[[2factor:authn.register.prompt]]', async function (deviceName) {
				const modal = await modals.dialog({
					message: '[[2factor:authn.modal.content]]',
					closeButton: false,
					className: 'text-center',
				});
				let request;
				try {
					request = await api.get('/plugins/2factor/authn/register', {});
				} catch (e) {
					modal.modal('hide');
					self.classList.remove('text-muted');
					alerts.error(e);
					return;
				}
				try {
					// WebAuthn requires user.id and challenge as BufferSource (Uint8Array)
					request.user.id = base64urlToUint8Array(request.user.id);
					request.challenge = base64urlToUint8Array(request.challenge);
					const response = await navigator.credentials.create({
						publicKey: request,
					});
					modal.modal('hide');

					// Encode binary fields for JSON transmission
					const payload = {
						id: response.id,
						rawId: arrayBufferToBase64url(response.rawId),
						response: {
							attestationObject: arrayBufferToBase64url(response.response.attestationObject),
							clientDataJSON: arrayBufferToBase64url(response.response.clientDataJSON),
						},
						clientExtensionResults: response.getClientExtensionResults(),
						deviceName: deviceName && deviceName.trim() ? deviceName.trim() : undefined,
						password,
					};

					api.post('/plugins/2factor/authn/register', payload).then(() => {
						alerts.success('[[2factor:authn.success]]');
						Settings.renderDevicesList();
						ajaxify.refresh();
					}).catch(alerts.error);
				} catch (e) {
					modal.modal('hide');
					self.classList.remove('text-muted');
					alerts.alert({
						title: '[[2factor:authn.error]]',
						message: e.message ? `(${e.name}) ${e.message}` : '[[2factor:authn.error.detail]]',
						timeout: 5000,
					});
				}
			});
		});
	};

	Settings.verifyTotp = function (key, token, modal, password) {
		api.post('/plugins/2factor/totp/register', {
			key: key,
			token: token,
			password,
		}).then(() => {
			modal.modal('hide');
			ajaxify.refresh();
			alerts.success('[[2factor:generate.success]]');
		}).catch(alerts.error);
	};

	Settings.generateBackupCodes = function () {
		$.ajax(config.relative_path + '/login/2fa/backup', {
			method: 'put',
			headers: {
				'x-csrf-token': config.csrf_token,
			},
		}).done(function (data) {
			benchpress.render('partials/2factor/generateBackupCodes', data).then(function (html) {
				modals.dialog({
					title: '[[2factor:backup.generate.title]]',
					message: html,
					onEscape: true,
				});
			});
		});
	};

	return Settings;
});
