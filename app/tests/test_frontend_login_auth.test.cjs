const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createI18n } = require('../frontend/js/i18n.js');
const AstroLogin = require('../frontend/js/login.js');

function loadCatalogs() {
    const baseDir = path.join(__dirname, '..', 'frontend', 'locales');
    return {
        en: JSON.parse(fs.readFileSync(path.join(baseDir, 'en.json'), 'utf8')),
        ru: JSON.parse(fs.readFileSync(path.join(baseDir, 'ru.json'), 'utf8')),
        uk: JSON.parse(fs.readFileSync(path.join(baseDir, 'uk.json'), 'utf8')),
    };
}

function installLocale(locale) {
    global.FrontendI18n = createI18n({
        catalogs: loadCatalogs(),
        queryString: `?locale=${locale}`,
        fetchFn: null,
    });
    return global.FrontendI18n.ready;
}

test('createAuthUiModel exposes key auth states', () => {
    const loginModel = AstroLogin.createAuthUiModel({ view: 'login', now: 0 });
    const resetModel = AstroLogin.createAuthUiModel({ view: 'reset', token: 'reset-token-1234567890', now: 0 });
    const checkEmailModel = AstroLogin.createAuthUiModel({
        view: 'check-email',
        lastEmail: 'astro@example.com',
        resendCooldownUntil: 30_000,
        now: 10_000,
    });
    const invalidModel = AstroLogin.createAuthUiModel({ view: 'reset', token: '', now: 0 });

    assert.equal(loginModel.view, 'login');
    assert.equal(resetModel.view, 'reset');
    assert.equal(resetModel.resetToken, 'reset-token-1234567890');
    assert.equal(checkEmailModel.view, 'check-email');
    assert.equal(checkEmailModel.cooldownSeconds, 20);
    assert.equal(checkEmailModel.resendEnabled, false);
    assert.equal(invalidModel.view, 'reset-invalid');
    assert.equal(invalidModel.invalidMessageKey, 'page.login.views.invalid.bodyInvalid');
});

test('post-auth redirect defaults to activation and rejects unsafe next targets', () => {
    assert.equal(AstroLogin.getPostAuthRedirect({}), '/');
    assert.equal(AstroLogin.getPostAuthRedirect({ next: '/clients?tab=charts' }), '/clients?tab=charts');
    assert.equal(AstroLogin.normalizeLocalRedirect('/login.html?next=/clients'), '');
    assert.equal(AstroLogin.normalizeLocalRedirect('https://evil.example/'), '');
    assert.equal(AstroLogin.parseAuthRoute('?next=%2Fforecast-new.html%3Flayer%3Dsolar_return').next, '/forecast-new.html?layer=solar_return');
});

test('createAuthUiModel exposes verification states', () => {
    const verifyCheckModel = AstroLogin.createAuthUiModel({
        view: 'verify-check-email',
        lastVerificationEmail: 'astro@example.com',
        verificationResendCooldownUntil: 20_000,
        now: 5_000,
    });
    const verifyInvalidModel = AstroLogin.createAuthUiModel({
        view: 'verify-loading',
        verifyToken: '',
        verifyInvalidReason: 'expired',
        now: 0,
    });

    assert.equal(verifyCheckModel.view, 'verify-check-email');
    assert.equal(verifyCheckModel.cooldownSeconds, 15);
    assert.equal(verifyCheckModel.resendEnabled, false);
    assert.equal(verifyInvalidModel.view, 'verify-invalid');
    assert.equal(verifyInvalidModel.verifyInvalidMessageKey, 'page.login.views.verifyInvalid.bodyExpired');
});

test('mapAuthErrorToKey classifies login and reset failures', () => {
    assert.equal(AstroLogin.mapAuthErrorToKey('login', 'Invalid credentials'), 'page.login.errors.invalidCredentials');
    assert.equal(AstroLogin.mapAuthErrorToKey('login', 'Account temporarily locked'), 'page.login.errors.rateLimited');
    assert.equal(AstroLogin.mapAuthErrorToKey('login', 'Email is not verified'), 'page.login.errors.emailNotVerified');
    assert.equal(AstroLogin.mapAuthErrorToKey('reset', 'Reset link has expired'), 'expired');
    assert.equal(AstroLogin.mapAuthErrorToKey('reset', 'Reset link has already been used'), 'used');
    assert.equal(AstroLogin.mapAuthErrorToKey('reset', 'Reset link is invalid'), 'invalid');
    assert.equal(AstroLogin.mapAuthErrorToKey('verify', 'Verification link has expired'), 'expired');
    assert.equal(AstroLogin.mapAuthErrorToKey('verify', 'Verification link has already been used'), 'used');
    assert.equal(AstroLogin.mapAuthErrorToKey('verify', 'Verification link is invalid'), 'invalid');
});

test('validateRegistrationPayload enforces registration fields and policy', () => {
    const invalid = AstroLogin.validateRegistrationPayload({
        email: 'bad-email',
        password: 'weakpass',
        confirmPassword: 'other',
        firstName: 'A'.repeat(101),
        planCode: 'pro',
    });
    assert.equal(invalid.valid, false);
    assert.equal(invalid.errors.email, 'page.login.validation.emailInvalid');
    assert.equal(invalid.errors.password, 'page.login.validation.passwordPolicy');
    assert.equal(invalid.errors.confirmPassword, 'page.login.validation.passwordMismatch');
    assert.equal(invalid.errors.firstName, 'page.login.validation.nameTooLong');
    assert.equal(invalid.errors.planCode, 'page.login.validation.accountTypeInvalid');

    const valid = AstroLogin.validateRegistrationPayload({
        email: 'astro@example.com',
        password: 'Strong123',
        confirmPassword: 'Strong123',
        firstName: 'Ihor',
        lastName: 'Skakovskyi',
        planCode: 'solo',
        marketingEmailConsent: true,
    });
    assert.equal(valid.valid, true);
    assert.deepEqual(valid.errors, {});
    assert.equal(valid.values.planCode, 'solo');
    assert.equal(valid.values.marketingEmailConsent, true);

    const defaultPlan = AstroLogin.validateRegistrationPayload({
        email: 'trial@example.com',
        password: 'Strong123',
        confirmPassword: 'Strong123',
    });
    assert.equal(defaultPlan.valid, true);
    assert.equal(defaultPlan.values.planCode, 'trial');
    assert.equal(defaultPlan.values.marketingEmailConsent, false);
});

test('new auth copy is localized for en, ru, uk', async () => {
    for (const locale of ['en', 'ru', 'uk']) {
        await installLocale(locale);
        const title = global.FrontendI18n.t('page.login.views.reset.title');
        const success = global.FrontendI18n.t('page.login.views.success.body');
        const resend = global.FrontendI18n.t('page.login.actions.resendLink');
        const registerTitle = global.FrontendI18n.t('page.login.views.register.title');
        const verifyTitle = global.FrontendI18n.t('page.login.views.verifySuccess.title');
        const accountReady = global.FrontendI18n.t('page.login.status.accountReady');
        const spamTitle = global.FrontendI18n.t('page.login.hints.emailDeliverySpamTitle');
        const spamHint = global.FrontendI18n.t('page.login.hints.emailDeliverySpam');
        const accountType = global.FrontendI18n.t('page.login.fields.accountType.label');
        const planName = global.FrontendI18n.t('page.plan.names.solo');

        assert.notEqual(title, 'page.login.views.reset.title');
        assert.notEqual(success, 'page.login.views.success.body');
        assert.notEqual(resend, 'page.login.actions.resendLink');
        assert.notEqual(registerTitle, 'page.login.views.register.title');
        assert.notEqual(verifyTitle, 'page.login.views.verifySuccess.title');
        assert.notEqual(accountReady, 'page.login.status.accountReady');
        assert.notEqual(spamTitle, 'page.login.hints.emailDeliverySpamTitle');
        assert.notEqual(spamHint, 'page.login.hints.emailDeliverySpam');
        assert.notEqual(accountType, 'page.login.fields.accountType.label');
        assert.notEqual(planName, 'page.plan.names.solo');
    }

    delete global.FrontendI18n;
});

test('cooldown and invalid copy follow active locale', async () => {
    await installLocale('ru');
    const ruCooldown = AstroLogin.createCooldownLabel(15);
    const ruInvalid = global.FrontendI18n.t('page.login.views.invalid.bodyExpired');
    assert.equal(ruCooldown, 'Повтор через 15 с');
    assert.match(ruInvalid, /истек/i);

    await global.FrontendI18n.setLocale('uk', { persist: false });
    const ukCooldown = AstroLogin.createCooldownLabel(9);
    const ukSuccess = global.FrontendI18n.t('page.login.views.success.title');
    assert.equal(ukCooldown, 'Повтор через 9 с');
    assert.match(ukSuccess, /Пароль оновлено/i);

    delete global.FrontendI18n;
});

test('authenticated users are redirected away from register mode', async () => {
    await installLocale('en');

    let redirectedTo = null;
    const app = AstroLogin.createAuthApp({
        document: {
            title: 'Login',
            body: { dataset: {} },
            getElementById() { return null; },
            querySelector() { return null; },
            querySelectorAll() { return []; },
            addEventListener() {},
        },
        history: {
            replaceState() {},
        },
        location: {
            search: '?mode=register',
        },
        fetchFn: async () => ({
            ok: false,
            json: async () => ({}),
        }),
        getCurrentAstrologer: async () => ({ email: 'astro@example.com' }),
        redirect: (href) => {
            redirectedTo = href;
        },
    });

    await app.init();

    assert.equal(redirectedTo, '/');

    delete global.FrontendI18n;
});

test('reset mode does not redirect authenticated users before token flow', async () => {
    await installLocale('en');

    let redirectedTo = null;
    const app = AstroLogin.createAuthApp({
        document: {
            title: 'Login',
            body: { dataset: {} },
            getElementById() { return null; },
            querySelector() { return null; },
            querySelectorAll() { return []; },
            addEventListener() {},
        },
        history: {
            replaceState() {},
        },
        location: {
            search: '?mode=reset&token=test-token',
        },
        fetchFn: async () => ({
            ok: false,
            json: async () => ({}),
        }),
        getCurrentAstrologer: async () => ({ email: 'astro@example.com' }),
        redirect: (href) => {
            redirectedTo = href;
        },
    });

    await app.init();

    assert.equal(redirectedTo, null);

    delete global.FrontendI18n;
});

test('google oauth callback retries session lookup before failing', async () => {
    await installLocale('en');

    let redirectedTo = null;
    const signOutCalls = [];
    let sessionReads = 0;
    let authChecks = 0;
    let googlePayload = null;
    const waits = [];

    const app = AstroLogin.createAuthApp({
        document: {
            title: 'Login',
            body: { dataset: {} },
            getElementById() { return null; },
            querySelector() { return null; },
            querySelectorAll() { return []; },
            addEventListener() {},
        },
        history: {
            replaceState() {},
        },
        location: {
            search: '?oauth=callback',
        },
        fetchFn: async (url, init = {}) => {
            if (String(url).endsWith('/auth/frontend-config')) {
                return {
                    ok: true,
                    json: async () => ({
                        supabase_url: 'https://example.supabase.co',
                        supabase_anon_key: 'anon-key',
                    }),
                };
            }
            if (String(url).endsWith('/auth/google')) {
                googlePayload = JSON.parse(init.body);
                return {
                    ok: true,
                    json: async () => ({ email: 'astro@example.com' }),
                };
            }
            throw new Error(`Unexpected fetch: ${url}`);
        },
        supabaseFactory: () => ({
            auth: {
                getSession: async () => {
                    sessionReads += 1;
                    if (sessionReads === 1) {
                        return { data: { session: null }, error: null };
                    }
                    return { data: { session: { access_token: 'google-access-token' } }, error: null };
                },
                signOut: async (options) => {
                    signOutCalls.push(options);
                },
            },
        }),
        getCurrentAstrologer: async () => {
            authChecks += 1;
            if (authChecks === 1) {
                return null;
            }
            return { email: 'astro@example.com' };
        },
        wait: async (ms) => {
            waits.push(ms);
        },
        redirect: (href) => {
            redirectedTo = href;
        },
    });

    await app.init();

    assert.equal(sessionReads, 2);
    assert.equal(authChecks, 2);
    assert.deepEqual(waits, [300]);
    assert.deepEqual(googlePayload, { access_token: 'google-access-token' });
    assert.deepEqual(signOutCalls, [{ scope: 'local' }]);
    assert.equal(redirectedTo, '/');

    delete global.FrontendI18n;
});

test('google oauth callback exchanges auth code before polling session', async () => {
    await installLocale('en');

    let redirectedTo = null;
    let sessionReads = 0;
    let authChecks = 0;
    let exchangeCalls = 0;
    let googlePayload = null;
    const waits = [];

    const app = AstroLogin.createAuthApp({
        document: {
            title: 'Login',
            body: { dataset: {} },
            getElementById() { return null; },
            querySelector() { return null; },
            querySelectorAll() { return []; },
            addEventListener() {},
        },
        history: {
            replaceState() {},
        },
        location: {
            search: '?oauth=callback&code=oauth-code-123',
        },
        fetchFn: async (url, init = {}) => {
            if (String(url).endsWith('/auth/frontend-config')) {
                return {
                    ok: true,
                    json: async () => ({
                        supabase_url: 'https://example.supabase.co',
                        supabase_anon_key: 'anon-key',
                    }),
                };
            }
            if (String(url).endsWith('/auth/google')) {
                googlePayload = JSON.parse(init.body);
                return {
                    ok: true,
                    json: async () => ({ email: 'astro@example.com' }),
                };
            }
            throw new Error(`Unexpected fetch: ${url}`);
        },
        supabaseFactory: () => ({
            auth: {
                getSession: async () => {
                    sessionReads += 1;
                    return { data: { session: null }, error: null };
                },
                exchangeCodeForSession: async (code) => {
                    exchangeCalls += 1;
                    assert.equal(code, 'oauth-code-123');
                    return { data: { session: { access_token: 'google-access-token' } }, error: null };
                },
                signOut: async () => {},
            },
        }),
        getCurrentAstrologer: async () => {
            authChecks += 1;
            if (authChecks === 1) {
                return null;
            }
            return { email: 'astro@example.com' };
        },
        wait: async (ms) => {
            waits.push(ms);
        },
        redirect: (href) => {
            redirectedTo = href;
        },
    });

    await app.init();

    assert.equal(sessionReads, 1);
    assert.equal(exchangeCalls, 1);
    assert.equal(authChecks, 2);
    assert.deepEqual(waits, [300]);
    assert.deepEqual(googlePayload, { access_token: 'google-access-token' });
    assert.equal(redirectedTo, '/');

    delete global.FrontendI18n;
});

test('google oauth callback tolerates slower supabase session hydration', async () => {
    await installLocale('en');

    let redirectedTo = null;
    let sessionReads = 0;
    let authChecks = 0;
    let googlePayload = null;
    const waits = [];

    const app = AstroLogin.createAuthApp({
        document: {
            title: 'Login',
            body: { dataset: {} },
            getElementById() { return null; },
            querySelector() { return null; },
            querySelectorAll() { return []; },
            addEventListener() {},
        },
        history: {
            replaceState() {},
        },
        location: {
            search: '?oauth=callback',
        },
        fetchFn: async (url, init = {}) => {
            if (String(url).endsWith('/auth/frontend-config')) {
                return {
                    ok: true,
                    json: async () => ({
                        supabase_url: 'https://example.supabase.co',
                        supabase_anon_key: 'anon-key',
                    }),
                };
            }
            if (String(url).endsWith('/auth/google')) {
                googlePayload = JSON.parse(init.body);
                return {
                    ok: true,
                    json: async () => ({ email: 'astro@example.com' }),
                };
            }
            throw new Error(`Unexpected fetch: ${url}`);
        },
        supabaseFactory: () => ({
            auth: {
                getSession: async () => {
                    sessionReads += 1;
                    if (sessionReads < 11) {
                        return { data: { session: null }, error: null };
                    }
                    return { data: { session: { access_token: 'google-access-token' } }, error: null };
                },
                signOut: async () => {},
            },
        }),
        getCurrentAstrologer: async () => {
            authChecks += 1;
            if (authChecks === 1) {
                return null;
            }
            return { email: 'astro@example.com' };
        },
        wait: async (ms) => {
            waits.push(ms);
        },
        redirect: (href) => {
            redirectedTo = href;
        },
    });

    await app.init();

    assert.equal(sessionReads, 11);
    assert.equal(authChecks, 2);
    assert.equal(waits.filter((ms) => ms === 300).length, 10);
    assert.deepEqual(googlePayload, { access_token: 'google-access-token' });
    assert.equal(redirectedTo, '/');

    delete global.FrontendI18n;
});

test('google oauth callback redirects even when the session-readiness poll never confirms', async () => {
    // Regression: POST /auth/google succeeding means the backend already issued
    // the session cookie. If the follow-up /auth/me poll never confirms (blocked
    // fetch, extension, transient hiccup — reproducible outside incognito), the
    // user must still be sent into the app instead of being stranded on the
    // login page with a perfectly valid session.
    await installLocale('en');

    let redirectedTo = null;
    let authChecks = 0;
    let googlePayload = null;
    const waits = [];

    const app = AstroLogin.createAuthApp({
        document: {
            title: 'Login',
            body: { dataset: {} },
            getElementById() { return null; },
            querySelector() { return null; },
            querySelectorAll() { return []; },
            addEventListener() {},
        },
        history: {
            replaceState() {},
        },
        location: {
            search: '?oauth=callback',
        },
        fetchFn: async (url, init = {}) => {
            if (String(url).endsWith('/auth/frontend-config')) {
                return {
                    ok: true,
                    json: async () => ({
                        supabase_url: 'https://example.supabase.co',
                        supabase_anon_key: 'anon-key',
                    }),
                };
            }
            if (String(url).endsWith('/auth/google')) {
                googlePayload = JSON.parse(init.body);
                return {
                    ok: true,
                    json: async () => ({ email: 'astro@example.com' }),
                };
            }
            throw new Error(`Unexpected fetch: ${url}`);
        },
        supabaseFactory: () => ({
            auth: {
                getSession: async () => ({
                    data: { session: { access_token: 'google-access-token' } },
                    error: null,
                }),
                signOut: async () => {},
            },
        }),
        // /auth/me never confirms the session on the callback page.
        getCurrentAstrologer: async () => {
            authChecks += 1;
            return null;
        },
        wait: async (ms) => {
            waits.push(ms);
        },
        redirect: (href) => {
            redirectedTo = href;
        },
    });

    await app.init();

    // The poll was attempted and exhausted, but the redirect still fired.
    assert.ok(authChecks > 1);
    assert.deepEqual(googlePayload, { access_token: 'google-access-token' });
    assert.equal(redirectedTo, '/');

    delete global.FrontendI18n;
});

function createCallbackApp({ search, fetchFn, supabaseAuth, prepareAuthStorage }) {
    return AstroLogin.createAuthApp({
        document: {
            title: 'Login',
            body: { dataset: {} },
            getElementById() { return null; },
            querySelector() { return null; },
            querySelectorAll() { return []; },
            addEventListener() {},
        },
        history: { replaceState() {} },
        location: { search },
        fetchFn: async (url, init = {}) => {
            if (String(url).endsWith('/auth/frontend-config')) {
                return {
                    ok: true,
                    json: async () => ({
                        supabase_url: 'https://example.supabase.co',
                        supabase_anon_key: 'anon-key',
                    }),
                };
            }
            if (fetchFn) return fetchFn(url, init);
            throw new Error(`Unexpected fetch: ${url}`);
        },
        supabaseFactory: () => ({ auth: supabaseAuth }),
        prepareAuthStorage,
        getCurrentAstrologer: async () => null,
        wait: async () => {},
        redirect: () => {
            throw new Error('a failed sign-in must not redirect');
        },
    });
}

function captureAnalytics() {
    const events = [];
    global.AstroAnalytics = { track: (event, props) => events.push({ event, props }) };
    const warn = console.warn;
    console.warn = () => {};
    return {
        events,
        restore() {
            delete global.AstroAnalytics;
            console.warn = warn;
        },
    };
}

test('google callback reports a lost PKCE verifier as a supabase_session failure', async () => {
    // Regression (2026-11-10): with localStorage full, supabase-js keeps the
    // verifier in memory, the redirect wipes it, and the callback has nothing to
    // exchange. The page used to fail without a trace.
    await installLocale('en');
    const analytics = captureAnalytics();
    let backendCalls = 0;
    const missing = Object.assign(new Error('PKCE code verifier not found in storage.'), {
        name: 'AuthPKCECodeVerifierMissingError',
        code: 'pkce_code_verifier_not_found',
    });

    const app = createCallbackApp({
        search: '?oauth=callback&code=oauth-code-123',
        fetchFn: async () => {
            backendCalls += 1;
            return { ok: true, json: async () => ({}) };
        },
        supabaseAuth: {
            getSession: async () => ({ data: { session: null }, error: null }),
            exchangeCodeForSession: async () => ({ data: { session: null }, error: missing }),
        },
        prepareAuthStorage: () => ({ available: true, writable: true, freedEntries: 3 }),
    });

    await app.init();
    analytics.restore();

    assert.equal(backendCalls, 0);
    assert.equal(app.state.statusText, 'Google sign-in could not be completed.');
    assert.deepEqual(analytics.events, [{
        event: 'login_failed',
        props: {
            method: 'google',
            stage: 'supabase_session',
            reason: 'pkce_code_verifier_not_found',
            status: null,
            storage_writable: true,
            storage_freed: 3,
        },
    }]);
    delete global.FrontendI18n;
});

test('google callback reports a backend rejection with its status', async () => {
    await installLocale('en');
    const analytics = captureAnalytics();

    const app = createCallbackApp({
        search: '?oauth=callback',
        fetchFn: async () => ({
            ok: false,
            status: 401,
            json: async () => ({ detail: 'Invalid Supabase token: expired' }),
        }),
        supabaseAuth: {
            getSession: async () => ({ data: { session: { access_token: 'token' } }, error: null }),
        },
    });

    await app.init();
    analytics.restore();

    assert.equal(analytics.events.length, 1);
    assert.equal(analytics.events[0].props.stage, 'backend');
    assert.equal(analytics.events[0].props.reason, 'http_401');
    assert.equal(analytics.events[0].props.status, 401);
    // The free-text detail never reaches analytics.
    assert.ok(!JSON.stringify(analytics.events).includes('expired'));
    delete global.FrontendI18n;
});

test('google callback explains blocked site storage instead of the generic failure', async () => {
    await installLocale('en');
    const analytics = captureAnalytics();

    const app = createCallbackApp({
        search: '?oauth=callback&code=oauth-code-123',
        supabaseAuth: {
            getSession: async () => ({ data: { session: null }, error: null }),
            exchangeCodeForSession: async () => ({ data: { session: null }, error: new Error('gse') }),
        },
        prepareAuthStorage: () => ({ available: true, writable: false, freedEntries: 12 }),
    });

    await app.init();
    analytics.restore();

    assert.match(app.state.statusText, /site data for steliara\.com/);
    assert.equal(analytics.events[0].props.storage_writable, false);
    assert.equal(analytics.events[0].props.storage_freed, 12);
    delete global.FrontendI18n;
});

test('google callback carries the provider error code from the redirect', async () => {
    await installLocale('en');
    const analytics = captureAnalytics();

    const app = createCallbackApp({
        search: '?oauth=callback&error=access_denied',
        supabaseAuth: {
            getSession: async () => ({ data: { session: null }, error: null }),
        },
    });

    await app.init();
    analytics.restore();

    assert.equal(analytics.events[0].props.stage, 'oauth_error');
    assert.equal(analytics.events[0].props.reason, 'access_denied');
    delete global.FrontendI18n;
});

test('supabase-js is loaded only after localStorage has been prepared', async () => {
    // supabase-js tests localStorage once, while its file executes. Loading it
    // before prepareAuthStorage() would lock a full quota into memory mode.
    await installLocale('en');
    const order = [];
    let appended = null;
    let createdWith = null;

    const app = AstroLogin.createAuthApp({
        document: {
            title: 'Login',
            body: { dataset: {} },
            head: {
                appendChild(script) {
                    order.push('load');
                    appended = script;
                    global.supabase = {
                        createClient: (url) => {
                            createdWith = url;
                            return { auth: { getSession: async () => ({ data: { session: null } }) } };
                        },
                    };
                    script.onload();
                },
            },
            createElement: () => ({}),
            getElementById() { return null; },
            querySelector() { return null; },
            querySelectorAll() { return []; },
            addEventListener() {},
        },
        history: { replaceState() {} },
        location: { search: '' },
        fetchFn: async (url) => {
            if (String(url).endsWith('/auth/frontend-config')) {
                return {
                    ok: true,
                    json: async () => ({ supabase_url: 'https://example.supabase.co', supabase_anon_key: 'anon-key' }),
                };
            }
            return { ok: false, json: async () => ({}) };
        },
        prepareAuthStorage: () => {
            order.push('prepare');
            return { available: true, writable: true, freedEntries: 0 };
        },
        getCurrentAstrologer: async () => null,
    });

    await app.init();
    delete global.supabase;

    assert.deepEqual(order, ['prepare', 'load']);
    assert.match(appended.src, /supabase-js@\d+\.\d+\.\d+\/dist\/umd\/supabase\.js$/);
    assert.match(appended.integrity, /^sha384-/);
    assert.equal(appended.crossOrigin, 'anonymous');
    assert.equal(createdWith, 'https://example.supabase.co');
    assert.equal(app.state.googleEnabled, true);
    delete global.FrontendI18n;
});

test('login.html preloads exactly the supabase-js file that login.js loads', () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'frontend', 'login.html'), 'utf8');
    const source = fs.readFileSync(path.join(__dirname, '..', 'frontend', 'js', 'login.js'), 'utf8');
    const url = source.match(/SUPABASE_JS_URL = '([^']+)'/)[1];
    const integrity = source.match(/SUPABASE_JS_INTEGRITY = '([^']+)'/)[1];
    assert.ok(html.includes(`href="${url}" integrity="${integrity}"`));
    // No <script> tag may load the library before login.js prepares storage.
    assert.ok(!/<script[^>]+supabase-js/.test(html));
});

test('the storage message exists in every catalog', () => {
    const baseDir = path.join(__dirname, '..', 'frontend', 'locales');
    for (const locale of ['en', 'de', 'ru', 'uk']) {
        const page = JSON.parse(fs.readFileSync(path.join(baseDir, `${locale}.json`), 'utf8')).page.login;
        assert.ok(page.errors.googleStorage, `${locale} googleStorage`);
    }
});

test('promo input is normalised the way the backend normalises it', () => {
    assert.equal(AstroLogin.normalizePromoInput('  DAV2026 '), 'dav2026');
    assert.equal(AstroLogin.normalizePromoInput('dav-2026_x'), 'dav-2026_x');
    assert.equal(AstroLogin.normalizePromoInput(''), '');
    assert.equal(AstroLogin.normalizePromoInput('-leading'), '');
    assert.equal(AstroLogin.normalizePromoInput('a'), '');
    assert.equal(AstroLogin.normalizePromoInput('has space'), '');
    assert.equal(AstroLogin.normalizePromoInput('x'.repeat(65)), '');
});

test('the promo field and its messages exist in every catalog', () => {
    const baseDir = path.join(__dirname, '..', 'frontend', 'locales');
    for (const locale of ['en', 'de', 'ru', 'uk']) {
        const page = JSON.parse(fs.readFileSync(path.join(baseDir, `${locale}.json`), 'utf8')).page.login;
        assert.ok(page.fields.promoCode.label, `${locale} label`);
        assert.ok(page.fields.promoCode.placeholder, `${locale} placeholder`);
        assert.ok(page.promo.invalid, `${locale} invalid`);
    }
});

for (const role of ['student', 'practitioner']) {
    test('registration continues through password auth for ' + role, async () => {
        const { JSDOM } = require('jsdom');
        const dom = new JSDOM(fs.readFileSync(path.join(__dirname, '../frontend/login.html'), 'utf8'),
            {url:'https://example.test/login.html?mode=register'});
        const {document, location, history} = dom.window;
        const requests = [];
        let destination;
        await installLocale('en');
        try {
            const app = AstroLogin.createAuthApp({
                document, location, history, supabaseFactory: {},
                getCurrentAstrologer: async () => null,
                redirect: url => { destination = url; },
                fetchFn: async (url, options) => {
                    if (options.method === 'POST') requests.push([url, JSON.parse(options.body)]);
                    return {ok: !(url.endsWith('/login') && role === 'practitioner'), json: async () => ({})};
                },
            });
            await app.init();
            const form = document.getElementById('registerForm');
            assert.equal(form.hidden, true);
            document.querySelector('[data-practice=student]').click();
            document.getElementById('changePractice').click();
            assert.equal(form.hidden, true);
            document.querySelector('[data-practice="' + role + '"]').click();
            assert.equal(form.hidden, false);
            document.getElementById('registerEmail').value = 'demo@example.com';
            for (const id of ['registerPassword','registerPasswordConfirm']) {
                document.getElementById(id).value = 'DemoTrial123!';
            }
            document.getElementById('registerSubmit').click();
            await new Promise(resolve => setImmediate(resolve));
            assert.deepEqual(requests.map(([url]) => url.split('/').pop()), ['register','login']);
            assert.deepEqual(requests[1][1], {email:'demo@example.com',password:'DemoTrial123!'});
            assert.equal(document.getElementById('registerPassword').value, '');
            if (role === 'student') assert.equal(destination, '/?firstChart=study');
            else {
                assert.equal(destination, undefined);
                assert.equal(app.state.view, 'login');
            }
        } finally {
            dom.window.close();
            delete global.FrontendI18n;
        }
    });
}

test('first touch requires consent and excludes the Google authorization origin', () => {
    const { JSDOM } = require('jsdom');
    const source = fs.readFileSync(path.join(__dirname, '../frontend/js/analytics.js'), 'utf8');
    function load(referrer, consent, query = '', previous = '') {
        const dom = new JSDOM('<body><script></script></body>', {
            url: 'https://example.test/login.html' + query, referrer, runScripts: 'outside-only',
        });
        try {
            const w = dom.window;
            if (previous) w.document.cookie = previous;
            if (consent) w.localStorage.setItem('steliara_consent', consent);
            w.__RUNTIME_CONFIG__ = {posthogKey: 'test'};
            let ready;
            w.posthog = {__SV: 1, init(_, options) {ready = options.loaded;}, register() {}};
            w.eval(source);
            ready(w.posthog);
            return w.document.cookie;
        } finally { dom.window.close(); }
    }
    const oauth = 'https://accounts.google.com/';
    const ref = 'https://www.google.com/search?q=private';
    for (const consent of [null, 'denied']) assert.equal(load(ref, consent), '');
    assert.equal(load(oauth, 'granted'), '');
    const delayed = load('https://example.test/cloud?utm_source=school&private=secret', 'granted');
    assert.deepEqual(JSON.parse(decodeURIComponent(delayed.split('=')[1])),
        {utm_source: 'school', landing_path: '/cloud'});
    const cookie = load(ref, 'granted', '?utm_source=school');
    const saved = JSON.parse(decodeURIComponent(cookie.split('=')[1]));
    assert.equal(saved.referrer, 'https://www.google.com');
    assert.equal(saved.utm_source, 'school');
    assert.equal(load(oauth, 'granted', '', cookie), cookie);
});

test('signup reports the method once without exposing the dedupe key', () => {
    const { JSDOM } = require('jsdom');
    const dom = new JSDOM('<body><script></script></body>', {
        url: 'https://example.test/login.html', runScripts: 'outside-only',
    });
    try {
        const w = dom.window;
        w.__RUNTIME_CONFIG__ = { posthogKey: 'test', ga4MeasurementId: 'G-TEST' };
        w.localStorage.setItem('steliara_consent', 'granted');
        w.posthog = { __SV: 1, init() {}, capture() {} };
        w.eval(fs.readFileSync(path.join(__dirname, '../frontend/js/analytics.js'), 'utf8'));
        const calls = [];
        w.gtag = (...args) => calls.push(args);
        for (let i = 0; i < 2; i++) w.AstroAnalytics.signup('email', {}, 'email:test@example.test');
        assert.deepEqual(calls.map(args => args[1]), ['sign_up', 'trial_start']);
        assert.equal(calls[0][2].method, 'email');
        assert.ok(!JSON.stringify(calls).includes('test@example.test'));
    } finally { dom.window.close(); }
});
