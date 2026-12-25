const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

function page(slug) {
    const file = path.join(__dirname, '../frontend', slug + '.html');
    return new JSDOM(fs.readFileSync(file, 'utf8')).window.document;
}

for (const [guide, landing] of [
    ['best-astrology-software-for-mac', 'cloud-astrology-software'],
    ['best-astrology-software-for-professional-practice', 'astrology-practice-management'],
    ['what-software-do-professional-astrologers-use', 'record-astrology-consultations'],
]) {
    test(guide + ' links to the relevant professional workflow', () => {
        const link = page('answers/' + guide).querySelector('td a[href="/' + landing + '"]');
        assert.equal(link.textContent, 'Steliara');
        assert.ok(page(landing).querySelector('.hero a.btn-primary[href="/login.html?mode=register"]'));
    });
}
for (const slug of ['astroprocessor', 'zet-online', 'solar-fire-alternative', 'zet-online-uk', 'astroprocessor-uk', 'astrologer-workspace']) {
    test(slug + ' opens registration in the landing page language', () => {
        const doc = page(slug);
        const prefix = slug.endsWith('-uk') ? '/uk' : (doc.documentElement.lang === 'ru' ? '/ru' : '');
        const url = doc.querySelector('.hero a.btn-primary').getAttribute('href');
        assert.equal(url, prefix + '/login.html?mode=register');
        const login = page(prefix.slice(1) + (prefix ? '/' : '') + 'login');
        assert.equal(login.querySelectorAll('#practiceChoice [data-practice]').length, 2);
    });
}

test('Mac readers can reach import through either sign-in or role-based registration', () => {
    const guide = 'answers/how-to-move-charts-between-astrology-programs';
    const mac = page('answers/best-astrology-software-for-mac');
    assert.ok(mac.querySelector(`.cta-band a[href="/${guide}"]`));
    assert.ok(mac.querySelector('.cta-band a[href="/login.html?mode=register"]'));
    const { parseAuthRoute, getPostAuthRedirect } = require('../frontend/js/login.js');
    const doc = page(guide);
    for (const selector of ['.header-actions .btn-link', '.nav-cta', '.cta-band .btn-primary']) {
        const url = new URL(doc.querySelector(selector).getAttribute('href'), 'https://www.steliara.com');
        assert.equal(url.pathname, '/login.html');
        const route = parseAuthRoute(url.search);
        assert.equal(route.mode, selector.endsWith('.btn-link') ? '' : 'register');
        assert.equal(getPostAuthRedirect(route), '/account-settings.html?tab=import');
    }
});
