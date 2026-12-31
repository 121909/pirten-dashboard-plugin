const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const { parseHTML } = require('linkedom');
const routes = require('../src/routes.js');

const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const pageScript = new vm.Script(html.match(/<script type="module">([\s\S]*?)<\/script>/)[1].replace(/^import .*;$/m, ''));
const now = 1798675200;
const tick = () => new Promise(resolve => setImmediate(resolve));

function page(responses, localStorage) {
  const { document } = parseHTML(html);
  const requests = [];
  let interval;
  let time = now * 1000;
  function get(id) {
    return document.getElementById(id);
  }
  get('auto').checked = true;
  pageScript.runInNewContext({
    Date: class extends Date { static now() { return time; } },
    document, localStorage, ...routes,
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
  assert.match(dashboard.get('gatewayOverview').innerHTML, /gpt-6\.3-astra.*候选账号限流.*&lt;im\*\*\*/);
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

function graphData() {
  const names = ['abcd', 'uvwxy', '123****5678', 'abcdef123456', '😀你好世界'];
  const accounts = names.map((name, index) => ({
    id: `row-${index}`, name, provider: index < 3 ? 'custom-example' : 'second',
    enabled: index !== 4, available: true, lowBalance: index === 1, routingGroups: [index === 1 ? 'blue' : 'green'],
    rateLimits: index === 2 ? [{ scope: 'account', status: 429, state: 'active' }] : [], limiters: [], limiterGroups: [],
  }));
  const modelsByProvider = { 'custom-example': ['gpt-6.3-astra', 'gpt-6.2-sol'], second: ['gpt-6.1-sol', 'extra'] };
  const gptModels = Object.entries(modelsByProvider).flatMap(([provider, models]) => models.map(model => ({
    model, accounts: accounts.filter(item => item.provider === provider), state: 'candidate', providers: [provider],
  })));
  const keys = [{ label: 'Key #1', inFlight: 1, usage: {}, allowedAccounts: [], allowedModels: [], allowedProviders: [],
    modelListMode: 'allow', accountListMode: 'allow', providerListMode: 'allow', routingGroupListMode: 'allow', allowedRoutingGroups: [] }];
  return { ok: true, polling: { state: 'active' }, fetched_at: now, accounts, modelsByProvider, gptModels, keys };
}

test('standalone SVG reflects paths, scoped in-flight keys, cooldowns and masked grouped accounts', async () => {
  const data = graphData();
  data.providerNames = { 'custom-example': '自定义线路', second: '备用线路' };
  const dashboard = page([data]);
  await tick();
  const graph = dashboard.get('gatewayGraph');
  const rendered = dashboard.get('gateway').outerHTML;
  for (const { name } of data.accounts.slice(1)) assert.ok(!rendered.includes(name));
  for (const label of ['abcd', 'uvw***', '123***', 'abcdef***', '😀你好***', '自定义线路', '备用线路', 'Key #1 在途 1（未限定模型，无法定位到具体路由）']) assert.ok(rendered.includes(label), label);
  assert.equal(dashboard.get('gatewayAccountRows').querySelectorAll('details').length, 2);
  assert.match(rendered, /自定义线路 · 3 个账号 · 可用 3 · 低余额 1 · 冷却 1/);
  assert.ok(!rendered.includes('custom***'));
  assert.ok(!rendered.includes('secon***'));
  assert.equal(graph.querySelectorAll('path.route-edge').length, 9);
  assert.equal(graph.querySelectorAll('path.flow').length, 0);
  assert.ok(rendered.indexOf('在途汇总：Key #1 在途 1') < rendered.indexOf('<svg'));
  assert.ok(graph.querySelector('.inflight-summary').textContent.includes('Key #1 在途 1（未限定模型，无法定位到具体路由）'));
  assert.ok(graph.textContent.includes('当前无可按范围定位的在途请求'));
  const style = graph.querySelector('style').textContent;
  assert.match(style, /\.route-edge \{[^}]*stroke:var\(--line\);stroke-width:1\.2/);
  assert.doesNotMatch(style, /(?:\.route-edge|\.unavailable rect) \{[^}]*(dash|animation)/);
  assert.match(style, /\.flow \{[^}]*stroke:var\(--flow\);stroke-width:3;stroke-dasharray:/);
  assert.match(style, /prefers-reduced-motion:no-preference\) \{\s*\.route-map \.flow \{animation:route-flow/);
  assert.match(style, /@keyframes route-flow .*stroke-dashoffset:-/);
  assert.match(style, /\.unavailable rect \{fill:color-mix/);
  for (const label of ['实线 = 参与本路由', '蓝色流动 = 有请求在途（仅限定范围推断）', '可用', '低余额', '429 冷却', '不可用', '未知', '在途仅按限定范围 Key 的允许名单推断，并非实际命中']) assert.ok(graph.textContent.includes(label));
  for (const edge of graph.querySelectorAll('path.route-edge')) {
    const active = edge.classList.contains('flow');
    assert.equal(active, false);
    const marker = active ? 'flow-arrow' : 'route-arrow';
    assert.ok(graph.querySelector(`marker#${marker} polygon`));
    assert.equal(edge.getAttribute('marker-end'), `url(#${marker})`);
    assert.match(edge.querySelector('title').textContent, / → .*未推断到在途请求$/);
    assert.doesNotMatch(edge.outerHTML, /dash|animation|flow/);
  }
  const accounts = graph.querySelectorAll('[data-node^="a-"]');
  ['candidate', 'low', 'limited', 'candidate', 'unavailable'].forEach((state, index) => assert.ok(accounts[index].classList.contains(state)));
  const key = data.keys[0];
  Object.assign(key, { allowedModels: ['gpt-6.2-sol'], modelListMode: 'deny', allowedProviders: ['second'], providerListMode: 'deny',
    allowedAccounts: ['row-0'], accountListMode: 'deny', allowedRoutingGroups: ['blue'] });
  const scoped = page([data]);
  await tick();
  const flows = scoped.get('gatewayGraph').querySelectorAll('path.flow');
  assert.equal(flows.length, 2);
  assert.equal(flows[0].dataset.from, graph.querySelector('[data-node^="m-"]').dataset.node);
  assert.equal(flows[0].dataset.to, flows[1].dataset.from);
  assert.equal(flows[1].dataset.to, accounts[1].dataset.node);
  assert.match(flows[1].textContent, /自定义线路 → uvw\*\*\* .*Key #1 在途 1，限定模型、Provider、账号、路由组/);
  assert.equal(scoped.get('gatewayGraph').querySelector('.inflight-summary'), null);
  key.routingGroupListMode = 'deny';
  assert.ok(!routes.buildGraph(data).edges.some(edge => edge.active));
  data.accounts[1].routingGroups = null;
  assert.match(routes.buildGraph(data).notes[0], /路由组归属未知/);
  key.inFlight = 0;
  const idle = page([data]);
  await tick();
  assert.equal(idle.get('gatewayGraph').querySelectorAll('path.flow').length, 0);
  assert.equal(idle.get('gatewayGraph').querySelector('.inflight-summary'), null);
  assert.ok(idle.get('gatewayGraph').textContent.includes('当前无在途请求'));
});

test('unscoped in-flight keys only show a summary; scoped keys highlight matching paths; idle shows neither', async () => {
  const unscopedData = graphData();
  const unscoped = page([unscopedData]);
  await tick();
  const graph = unscoped.get('gatewayGraph');
  assert.equal(graph.querySelectorAll('path.flow').length, 0);
  assert.equal(graph.querySelectorAll('path.route-edge').length, 9);
  assert.match(graph.querySelector('.inflight-summary').textContent, /Key #1 在途 1（未限定模型，无法定位到具体路由）/);
  assert.ok(graph.innerHTML.indexOf('inflight-summary') < graph.innerHTML.indexOf('<svg'));
  assert.deepEqual(routes.buildGraph(unscopedData).summary, ['Key #1 在途 1（未限定模型，无法定位到具体路由）']);

  const scopedData = graphData();
  Object.assign(scopedData.keys[0], {
    allowedModels: ['gpt-6.2-sol'], modelListMode: 'allow',
    allowedProviders: ['custom-example'], providerListMode: 'allow',
    allowedAccounts: ['row-1'], accountListMode: 'allow'
  });
  const scoped = page([scopedData]);
  await tick();
  const scopedGraph = scoped.get('gatewayGraph');
  assert.equal(scopedGraph.querySelector('.inflight-summary'), null);
  const flows = Array.from(scopedGraph.querySelectorAll('path.flow'));
  assert.equal(flows.length, 2);
  assert.match(flows[0].querySelector('title').textContent, /gpt-6\.2-sol → custom-example .*限定模型、Provider、账号/);
  assert.match(flows[1].querySelector('title').textContent, /custom-example → uvw\*\*\* .*限定模型、Provider、账号/);
  assert.deepEqual(routes.buildGraph(scopedData).summary, []);

  const idleData = graphData();
  idleData.keys[0].inFlight = 0;
  const idle = page([idleData]);
  await tick();
  assert.equal(idle.get('gatewayGraph').querySelectorAll('path.flow').length, 0);
  assert.equal(idle.get('gatewayGraph').querySelector('.inflight-summary'), null);
  assert.deepEqual(routes.buildGraph(idleData).summary, []);
});

test('edge tooltips deduplicate scoped keys and exclude unscoped in-flight keys', async () => {
  const data = graphData();
  data.keys.push({ ...data.keys[0], label: 'Key #2', allowedAccounts: ['row-1'] });
  const dashboard = page([data]);
  await tick();
  const graph = dashboard.get('gatewayGraph');
  const titles = Array.from(graph.querySelectorAll('path.flow title'), title => title.textContent);
  assert.equal(titles.length, 3);
  assert.equal(titles.filter(title => title.includes('Key #2')).length, 3);
  for (const title of titles) assert.equal(title.includes('Key #1'), false);
  assert.ok(titles.some(title => title.includes('→ uvw***') && title.includes('Key #2')));
  assert.match(graph.querySelector('.inflight-summary').textContent, /Key #1 在途 1（未限定模型，无法定位到具体路由）/);
});

test('pointer sorting follows the drag, persists only IDs, confines accounts and resets', async () => {
  const data = graphData();
  let saved;
  const store = { getItem: () => saved, setItem: (_, value) => { saved = value; }, removeItem: () => { saved = null; } };
  const first = page([data], store);
  await tick();
  const svg = first.get('gatewayGraph').querySelector('svg');
  svg.setPointerCapture = () => {};
  svg.getBoundingClientRect = () => ({ height: 233 });
  const changed = [];
  for (const column of ['m', 'a', 'p']) {
    const target = svg.querySelector(`[data-node^="${column}-"]`);
    const edge = svg.querySelector(`path[data-from="${target.dataset.node}"],path[data-to="${target.dataset.node}"]`);
    const before = edge.getAttribute('d');
    const pointer = { button: 0, pointerId: 1, target, clientY: 12 };
    svg.onpointerdown(pointer);
    svg.onpointermove({ ...pointer, clientY: 450 });
    assert.notEqual(edge.getAttribute('d'), before);
    svg.onpointerup({ ...pointer, type: 'pointerup' });
    if (column === 'a') assert.equal(JSON.parse(saved).at(-3), target.dataset.node);
    changed.push([target.dataset.node, target.getAttribute('transform')]);
  }
  assert.ok(JSON.parse(saved).every(id => /^[map]-[a-z0-9]+$/.test(id)));
  assert.equal(JSON.parse(saved).at(-1), changed[1][0]);
  changed[1][1] = svg.querySelector(`[data-node="${changed[1][0]}"]`).getAttribute('transform');
  const next = page([data], store);
  await tick();
  const graph = next.get('gatewayGraph');
  for (const [id, transform] of changed) assert.equal(graph.querySelector(`[data-node="${id}"]`).getAttribute('transform'), transform);
  graph.querySelector('button').click();
  assert.equal(saved, null);
  assert.equal(graph.querySelector('[data-node^="m-"]').dataset.node, changed[0][0]);
});

test('provider display names are unmasked, ellipsize long labels with full tooltip and fall back to IDs', async () => {
  const data = graphData();
  const longName = '这是一个非常长的自定义线路名称';
  data.providerNames = { 'custom-example': longName, second: '' };
  const dashboard = page([data]);
  await tick();
  const graph = dashboard.get('gatewayGraph');
  const rendered = dashboard.get('gateway').outerHTML;
  assert.ok(!rendered.includes('custom***'));
  assert.ok(!rendered.includes('secon***'));
  assert.ok(rendered.includes(longName));
  const providerNodes = graph.querySelectorAll('[data-node^="p-"]');
  assert.equal(providerNodes.length, 2);
  assert.ok(providerNodes[0].textContent.includes('…'));
  assert.ok(providerNodes[0].querySelector('title').textContent.includes(`${longName} · `));
  assert.ok(providerNodes[0].getAttribute('aria-label').includes(longName));
  assert.ok(providerNodes[1].textContent.includes('second'));
  assert.ok([...graph.querySelectorAll('path.route-edge title')].some(title => title.textContent.includes(`${longName} →`)));

  const fallback = graphData();
  const missing = page([fallback]);
  await tick();
  assert.ok(missing.get('gateway').outerHTML.includes('custom-example · 3 个账号'));
  assert.ok(missing.get('gateway').outerHTML.includes('second'));
});
