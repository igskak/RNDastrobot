const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const read = file => fs.readFileSync(path.join(__dirname, '../frontend', file), 'utf8');
const settings = read('js/account-settings.js');
const render = settings.slice(settings.indexOf('function renderAccountPlan('), settings.indexOf('function getBodyLabel('));

test('billing gives trial users a plan choice without initiating a transaction', () => {
    const compare = { classList: { toggle() {} } };
    const card = { dataset: {}, classList: { toggle() {} } };
    const document = {
        querySelector: () => null,
        getElementById: id => ({ accountPlanCompareBtn: compare, accountPlanCard: card })[id],
    };
    const choices = [];
    const window = { AstroPlan: { showUpgradeModal: options => choices.push(options.reason) } };
    const draw = vm.runInNewContext(render + '\nrenderAccountPlan', {
        window, document, getPlanCode: me => me.plan_code,
    });
    for (const plan_code of ['trial', 'expired']) {
        const before = choices.length;
        draw({ plan_code });
        assert.equal(choices.length, before);
        assert.equal(compare.hidden, false);
        compare.onclick();
        assert.equal(choices.at(-1), 'compare');
    }
    for (const status of ['expired', 'canceled', 'cancelled']) {
        draw({ plan_code: 'expired', billing: { subscription: { status } } });
        assert.equal(compare.hidden, false);
        draw({ plan_code: 'pro', billing: { subscription: { status } } });
        assert.equal(compare.hidden, true);
    }
    for (const me of [{ plan_code: 'trial', billing: { subscription: {} } }, { plan_code: 'pro' }, { plan_code: 'standard' }]) {
        draw(me);
        assert.equal(compare.hidden, true);
        assert.equal(compare.onclick, null);
    }
});

test('each localized comparison lists the monthly prices from its public price cards', () => {
    for (const locale of ['en', 'ru', 'uk', 'de']) {
        const pricing = read((locale === 'en' ? '' : locale + '/') + 'pricing.html');
        const monthly = [...pricing.matchAll(/data-monthly="([^"]+)"/g)].map(match => match[1]);
        const plan = JSON.parse(read('locales/' + locale + '.json')).page.plan;
        assert.equal(monthly.length, 2);
        for (const [i, code] of ['standard', 'pro'].entries()) {
            assert.ok(plan.modal.copy.compare.includes(plan.names[code] + ' ' + monthly[i]));
        }
    }
});
