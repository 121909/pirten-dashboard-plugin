const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const pageScript = new vm.Script(html.match(/<script>([\s\S]*?)<\/script>/)[1]);
const now = 1798675200;
const tick = () => new Promise(resolve => setImmediate(resolve));

function page(responses) {
  const elements = new Map();
  const requests = [];
  let interval;
  let time = now * 1000;
  function get(id) {
    if (!elements.has(id)) {
      assert.ok(html.includes(`id="${id}"`), `missing page element ${id}`);
      elements.set(id, { style: {}, hidden: ['pollingNotice', 'gatewayAccounts', 'gatewayRoutes'].includes(id), checked: true });
    }
    return elements.get(id);
  }
  pageScript.runInNewContext({
    Date: class extends Date { static now() { return time; } },
    document: { getElementById: get },
    setInterval: (fn, delay) => { assert.equal(delay, 30000); interval = fn; },
    fetch: async url => {
      requests.push(url);
      if (url === '/api/gateway') return { ok: true, json: async () => responses.shift() };
      return { ok: true, json: async () => ({ ok: false, error: '官网模拟错误' }) };
    },
  });
  return { requests, get, refresh: () => get('refresh').onclick(), interval, advance: seconds => { time += seconds * 1000; } };
}

test('gateway renders independently, escapes account data and keeps stale rows during backoff', async () => {
  const data = {
    ok: true, fetched_at: now, polling: { state: 'active' }, usableKeyCount: 1,
    gptModels: [{ model: 'gpt-6.3-astra', state: 'limited', accounts: [{ name: '<img>', state: 'limited' }], providers: ['demo'] }],
    accounts: [{ id: 'demo-id', name: '<img>', provider: 'demo', enabled: true, available: true, maxRpm: 0, maxConcurrent: 2,
      limiters: [], limiterGroups: [], rateLimits: [{ model: 'gpt-6.3-astra', status: 429, state: 'active', at: now, resetAt: now + 120 }] }],
    modelsByProvider: { demo: ['gpt-6.3-astra'] },
    keys: [{ label: 'Key #1', accountListMode: 'allow', allowedAccounts: ['demo-id'], allowedProviders: [], allowedModels: [],
      routingGroupListMode: 'deny', allowedRoutingGroups: ['<group>'], inFlight: 0, usage: { daily: { requests: 5, tokens: 8 } } }],
  };
  const paused = { ...data, cached: true, polling: { state: 'paused', reason: 'rate_limited', resume_at: now + 120 } };
  const dashboard = page([data, paused, { ...data, fetched_at: now + 120 }]);
  await tick();
  assert.equal(dashboard.get('err').textContent, '官网模拟错误');
  assert.equal(dashboard.get('gatewayAccounts').hidden, false);
  assert.match(dashboard.get('gatewayOverview').innerHTML, /gpt-6\.3-astra.*候选账号限流.*&lt;img&gt;/);
  assert.match(dashboard.get('gatewayAccountRows').innerHTML, /429.*限流中/);
  assert.match(dashboard.get('gatewayRouteRows').innerHTML, /Key #1.*deny.*&lt;group&gt;/);
  assert.doesNotMatch(dashboard.get('gatewayRouteRows').innerHTML, /<img>|<group>/);
  const accountHtml = dashboard.get('gatewayAccountRows').innerHTML;
  dashboard.refresh();
  await tick();
  assert.match(dashboard.get('gatewayNotice').textContent, /触发限流.*正在显示上次成功的数据/);
  assert.equal(dashboard.get('gatewayAccountRows').innerHTML, accountHtml);
  dashboard.advance(30);
  dashboard.interval();
  await tick();
  assert.deepEqual(dashboard.requests, ['/api/data', '/api/gateway', '/api/data?refresh=1', '/api/gateway', '/api/data']);
  dashboard.get('auto').checked = false;
  dashboard.advance(90);
  dashboard.interval();
  assert.equal(dashboard.requests.length, 5);
  dashboard.refresh();
  await tick();
  assert.match(dashboard.get('gatewayNotice').textContent, /网关更新于/);
});

test('unreachable gateway is a standalone notice and manual refresh does not bypass pause', async () => {
  const dashboard = page([{ ok: false, polling: { state: 'paused', reason: 'unreachable', resume_at: now + 60 } }]);
  await tick();
  assert.match(dashboard.get('gatewayNotice').textContent, /暂时无法连接网关/);
  assert.equal(dashboard.get('gatewayRoutes').hidden, true);
  dashboard.refresh();
  await tick();
  assert.deepEqual(dashboard.requests, ['/api/data', '/api/gateway', '/api/data?refresh=1']);
});
