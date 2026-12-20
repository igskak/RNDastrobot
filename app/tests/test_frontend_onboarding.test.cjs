const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../frontend/js/onboarding.js'), 'utf8');

function createStorage() {
    const values = new Map();
    return {
        getItem(key) { return values.has(key) ? values.get(key) : null; },
        setItem(key, value) { values.set(key, String(value)); },
        removeItem(key) { values.delete(key); },
    };
}

function createHarness({ enabled = true, launchedAt = '2026-07-01T00:00:00Z', preferences, failLoad = false } = {}) {
    const listeners = new Map();
    const events = [];
    const patches = [];
    const document = {
        addEventListener(type, handler) {
            const bucket = listeners.get(type) || [];
            bucket.push(handler);
            listeners.set(type, bucket);
        },
        dispatchEvent(event) {
            for (const handler of listeners.get(event.type) || []) handler(event);
            return true;
        },
    };
    class CustomEvent {
        constructor(type, options = {}) {
            this.type = type;
            this.detail = options.detail;
        }
    }
    const initial = preferences || {
        onboarding: {
            version: 1,
            status: 'not_started',
            completed_steps: [],
            started_at: null,
            dismissed_at: null,
            completed_at: null,
        },
    };
    const window = {
        document,
        CustomEvent,
        console: { ...console, warn() {} },
        sessionStorage: createStorage(),
        __RUNTIME_CONFIG__: {
            onboardingV1Enabled: enabled,
            onboardingV1LaunchedAt: launchedAt,
        },
        AstroAnalytics: { track(name, props) { events.push({ name, props }); } },
        AstroAPI: {
            async getAccountPreferences() {
                if (failLoad) throw new Error('offline');
                return initial;
            },
            async patchAccountPreferences(payload) {
                patches.push(payload);
                return { ...initial, onboarding: payload.onboarding };
            },
            getCachedAstrologer() { return null; },
        },
    };
    window.window = window;
    window.globalThis = window;
    const context = vm.createContext(window);
    vm.runInContext(source, context);
    return { onboarding: context.AstroOnboarding, document, events, patches };
}

test('eligibility is limited to enabled trial/pro accounts', async () => {
    const disabled = createHarness({ enabled: false });
    let state = await disabled.onboarding.init({
        astrologer: { id: 'a', plan_code: 'trial', created_at: '2026-07-10T00:00:00Z' },
        charts: [],
        surface: 'clients',
    });
    assert.equal(state.eligible, false);

    const standard = createHarness();
    state = await standard.onboarding.init({
        astrologer: { id: 'b', plan_code: 'standard', created_at: '2026-07-10T00:00:00Z' },
        charts: [],
        surface: 'clients',
    });
    assert.equal(state.eligible, false);

    const trial = createHarness();
    state = await trial.onboarding.init({
        astrologer: { id: 'c', plan_code: 'trial', created_at: '2026-07-10T00:00:00Z' },
        charts: [],
        surface: 'clients',
    });
    assert.equal(state.eligible, true);
});

test('existing pre-launch accounts with charts are not interrupted', async () => {
    const harness = createHarness();
    const state = await harness.onboarding.init({
        astrologer: { id: 'a', plan_code: 'pro', created_at: '2026-06-01T00:00:00Z' },
        charts: [{ user_id: 'chart-1' }],
        surface: 'clients',
    });
    assert.equal(state.eligible, false);
    assert.deepEqual(Array.from(state.completed_steps), []);
});

test('new account with a chart resumes at the forecast step', async () => {
    const harness = createHarness();
    const state = await harness.onboarding.init({
        astrologer: { id: 'a', plan_code: 'pro', created_at: '2026-07-10T00:00:00Z' },
        charts: [{ user_id: 'chart-1' }],
        surface: 'forecast',
    });
    assert.equal(state.status, 'active');
    assert.deepEqual(Array.from(state.completed_steps), ['profile_chart']);
    assert.equal(harness.patches.length, 2); // start + completed step
});

test('step completion is idempotent and completes after a successful assistant answer', async () => {
    const harness = createHarness();
    await harness.onboarding.init({
        astrologer: { id: 'a', plan_code: 'trial', created_at: '2026-07-10T00:00:00Z' },
        charts: [],
        surface: 'clients',
    });
    await harness.onboarding.completeStep('profile_chart', 'chart_created');
    await harness.onboarding.completeStep('profile_chart', 'duplicate');
    await harness.onboarding.completeStep('forecast_ready', 'transit_render');
    await harness.onboarding.completeStep('assistant_answer', 'assistant_response');

    const state = harness.onboarding.getState();
    assert.equal(state.status, 'completed');
    assert.deepEqual(Array.from(state.completed_steps), ['profile_chart', 'forecast_ready', 'assistant_answer']);
    assert.equal(harness.events.filter((event) => event.name === 'onboarding_step_completed').length, 3);
    assert.equal(harness.events.filter((event) => event.name === 'onboarding_completed').length, 1);
});

test('preference load failure hides onboarding without breaking initialization', async () => {
    const harness = createHarness({ failLoad: true });
    const state = await harness.onboarding.init({
        astrologer: { id: 'a', plan_code: 'trial', created_at: '2026-07-10T00:00:00Z' },
        charts: [],
        surface: 'clients',
    });
    assert.equal(state.initialized, true);
    assert.equal(state.eligible, false);
});

test('learning analytics deduplicate milestones without storing PII', async () => {
    const harness = createHarness();
    await harness.onboarding.init({
        astrologer: { id: 'a', plan_code: 'pro', created_at: '2026-07-10T00:00:00Z' },
        charts: [{ user_id: 'chart-1' }],
        surface: 'forecast',
    });
    assert.equal(harness.onboarding.trackLearning('onboarding_control_used', {
        control: 'multi_wheel', milestone: 'multi_wheel_seen',
    }), true);
    assert.equal(harness.onboarding.trackLearning('onboarding_control_used', {
        control: 'multi_wheel', milestone: 'multi_wheel_seen',
    }), false);
    assert.equal(harness.onboarding.trackLearning('unknown_event', {}), false);
    assert.equal(harness.events.filter((event) => event.name === 'onboarding_control_used').length, 1);
});

test('skipping the import offer keeps the rest of onboarding active', async () => {
    const { onboarding, patches } = createHarness();
    await onboarding.init({
        astrologer: { id: 'a', plan_code: 'trial', created_at: '2026-07-10T00:00:00Z' },
        charts: [],
        surface: 'clients',
    });
    const state = await onboarding.setImportOffer('skipped', 'test');
    assert.equal(state.import_offer, 'skipped');
    assert.notEqual(state.status, 'dismissed');
    assert.equal(patches.at(-1).onboarding.import_offer, 'skipped');
});

test('successful import resumes onboarding journey and completes first chart step', async () => {
    const { onboarding, patches } = createHarness({
        preferences: {
            onboarding: {
                version: 1,
                status: 'not_started',
                completed_steps: [],
                import_offer: 'started',
            },
        },
    });
    const state = await onboarding.recordImportedChart('test');
    assert.equal(state.status, 'active');
    assert.equal(state.import_offer, 'completed');
    assert.deepEqual(Array.from(state.completed_steps), ['profile_chart']);
    assert.equal(patches.at(-1).onboarding.import_offer, 'completed');
});

test('settings import does not reactivate dismissed onboarding', async () => {
    const { onboarding } = createHarness({
        preferences: {
            onboarding: {
                version: 1,
                status: 'dismissed',
                completed_steps: [],
                import_offer: 'skipped',
            },
        },
    });
    const state = await onboarding.recordImportedChart('test');
    assert.equal(state.status, 'dismissed');
    assert.equal(state.import_offer, 'completed');
    assert.deepEqual(Array.from(state.completed_steps), []);
});

test('forecast follow-up waits for notes and opens only the active chart without sending its ID', () => {
    const forecast = fs.readFileSync(path.join(__dirname, '../frontend/js/forecast-new.js'), 'utf8');
    const code = forecast.slice(forecast.indexOf('function addFollowUpAction('),
        forecast.indexOf('function ensureForecastOnboardingDock('));
    const actions = [];
    const window = { AstroAnalytics: { track: (...args) => actions.push(JSON.stringify(args)) } };
    const state = { userId: 'private-id' };
    const buttons = [];
    const footer = { querySelector: () => buttons[0], prepend: button => buttons.push(button) };
    const dock = { querySelector: () => footer };
    const document = { createElement: () => ({ dataset: {}, addEventListener(event, fn) { this[event] = fn; } }) };
    const add = vm.runInNewContext(code + '\naddFollowUpAction', { window, state, document, t: key => key });
    add(dock);
    assert.equal(buttons.length, 0);
    window.chatWidget = {
        noteInput: {}, notesTarget: () => ({ chartId: 'other' }),
        setNotesSource: source => actions.push(source), openPanel: options => actions.push(options.view),
    };
    add(dock);
    add(dock);
    assert.equal(buttons.length, 1);
    assert.equal(buttons[0].dataset.i18n, 'page.onboarding.dock.followUp');
    buttons[0].click();
    assert.deepEqual(actions, []);
    window.chatWidget.notesTarget = () => ({ chartId: state.userId });
    buttons[0].click();
    assert.deepEqual(actions, ['astrologer', 'notes', '["follow_up_notes_opened",{"source":"forecast_dock"}]']);
});
