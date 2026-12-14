const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const source = require('node:fs').readFileSync(require.resolve('../frontend/js/consultation-call.js'), 'utf8');

for (const outcome of ['timeout', 'media', 'connected']) {
    test('host connection: ' + outcome, async () => {
        const elements = {}, reports = [];
        const getElementById = id => elements[id] ??= {
            hidden: id !== 'pageLoader', classList: { contains: () => false },
            querySelector: () => ({}), addEventListener(event, fn) { this[event] = fn; },
        };
        class Room {
            on() {}
            disconnect() {}
            async connect() {
                assert.equal(elements.callShell.hidden, true);
                if (outcome === 'timeout') throw Error('room connection has timed out (signal)');
            }
            localParticipant = {
                getTrackPublication() {},
                async enableCameraAndMicrophone() {
                    if (outcome === 'media') throw Error('denied');
                },
            };
        }
        vm.runInNewContext(source, {
            document: { getElementById },
            window: { location: { search: '?session_id=test' }, addEventListener() {} },
            LivekitClient: { Room, RoomEvent: {}, VideoPresets: {}, Track: { Source: {} } },
            URLSearchParams, setInterval() {}, clearInterval() {},
            async fetch(url, opts) {
                if (url.endsWith('/connection')) reports.push(JSON.parse(opts.body).outcome);
                return { ok: true, json: async () => ({}) };
            },
        });
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(reports, [outcome]);
        assert.equal(elements.callShell.hidden, outcome !== 'connected');
        assert.equal(elements.callErrorOverlay.hidden, outcome === 'connected');
        assert.equal(!!elements.btnEndCall.click, outcome === 'connected');
    });
}
