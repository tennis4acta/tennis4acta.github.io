'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const yaml = require('js-yaml');

const {
  buildCourtMgtConfig,
  verifyCourtMgt,
  runCli,
} = require('./generate_court_mgt');

function loadNormalizeCourtMgt() {
  const source = fs.readFileSync(path.join(__dirname, '../../js/tournament.js'), 'utf8');
  const context = {
    window: {},
    document: { readyState: 'complete', querySelectorAll: () => [], addEventListener() {} },
    localStorage: { getItem: () => '' },
    setInterval() {},
  };
  vm.createContext(context);
  vm.runInContext(source, context);
  return context.window.ACTCCourtMgt.normalizeCourtMgt;
}

function makeTempWorkspace(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'actc-cm-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, '_data', 'events'), { recursive: true });
  fs.mkdirSync(path.join(dir, '_data', 'schedules'), { recursive: true });
  fs.mkdirSync(path.join(dir, '_data', 'courts'), { recursive: true });
  return dir;
}

test('generates court management YAML, defaults to internal noindex page, binds events, and parses in tournament.js', async (t) => {
  const ws = makeTempWorkspace(t);
  const normalizeCourtMgt = loadNormalizeCourtMgt();

  fs.writeFileSync(
    path.join(ws, '_data', 'events', '2027-dubs-a.yml'),
    [
      '# Keep comment intact',
      'name: "A Grade Doubles"',
      'groups:',
      '  "A": ["T1 & T2 [1]", "T3 & T4", "T5 & T6"]',
      'schedule: "2027-doubles"',
      'rules:',
      '  advance: 2',
      '',
    ].join('\n'),
    'utf8'
  );
  fs.writeFileSync(
    path.join(ws, '_data', 'events', '2027-dubs-b.yml'),
    yaml.dump({
      name: 'B Grade Doubles',
      groups: { A: ['B1 & B2', 'B3 & B4', 'B5 & B6'] },
      schedule: '2027-doubles',
      rules: { advance: 2 },
    }),
    'utf8'
  );
  fs.writeFileSync(
    path.join(ws, '_data', 'schedules', '2027-doubles.json'),
    JSON.stringify({ courts: [1, 2, 14], rows: [] }, null, 2),
    'utf8'
  );

  const specPath = path.join(ws, 'spec.yml');
  fs.writeFileSync(
    specPath,
    yaml.dump({
      court_mgt_id: '2027-1121',
      court_mgt_title: '2027年11月21日 双打球场管理',
      date_text: '2027年11月21日（周日）',
      back_url: '/2027/1121/',
      back_label: '返回双打赛事页',
      schedule: '2027-doubles',
      schedule_url: '/2027/schedule/doubles/',
      schedule_label: '查看双打赛程',
      courts: [
        { id: 1, open: '8:00AM', close: '6:00PM' },
        { id: 2, open: '8:00AM', close: '6:00PM' },
        { id: 14, open: '9:30AM', close: '4:00PM' },
      ],
      events: [
        { id: '2027-dubs-a', short: '男A双', theme: 'a', url: '/2027/matches/doubles_a/' },
        { id: '2027-dubs-b', short: '男B双', theme: 'sapphire', url: '/2027/matches/doubles_b/' },
      ],
    }),
    'utf8'
  );

  await runCli(
    ['--spec', 'spec.yml', '--page', '2027/mgt/court_1121.md', '--permalink', '/2027/mgt/court_1121/'],
    ws
  );

  // Refuses overwrite without --force
  await assert.rejects(
    runCli(['--spec', 'spec.yml'], ws),
    /Refusing to overwrite existing court management config/
  );

  const cmYaml = yaml.load(fs.readFileSync(path.join(ws, '_data', 'courts', '2027-1121.yml'), 'utf8'));
  assert.deepEqual(cmYaml.courts, [
    { id: '1', note: '8:00AM–6:00PM' },
    { id: '2', note: '8:00AM–6:00PM' },
    { id: '14', note: '9:30AM–4:00PM' },
  ]);

  // Both events got court_mgt bound without losing comments or schedule
  const evAText = fs.readFileSync(path.join(ws, '_data', 'events', '2027-dubs-a.yml'), 'utf8');
  assert.match(evAText, /^# Keep comment intact/m);
  assert.equal(yaml.load(evAText).court_mgt, '2027-1121');
  assert.equal(yaml.load(evAText).schedule, '2027-doubles');
  assert.equal(yaml.load(fs.readFileSync(path.join(ws, '_data', 'events', '2027-dubs-b.yml'), 'utf8')).court_mgt, '2027-1121');

  // Internal page has noindex, nofollow + court_mgt.html include
  const pageMd = fs.readFileSync(path.join(ws, '2027/mgt/court_1121.md'), 'utf8');
  assert.match(pageMd, /^robots: noindex, nofollow$/m);
  assert.match(pageMd, /\{%\s*include court_mgt\.html id="2027-1121"\s*%\}/);

  // Embedded JSON shape is accepted by production normalizeCourtMgt
  const embedded = {
    id: '2027-1121',
    title: cmYaml.title,
    courts: cmYaml.courts,
    schedule: JSON.parse(fs.readFileSync(path.join(ws, '_data', 'schedules', '2027-doubles.json'), 'utf8')),
    events: cmYaml.events.map(ev => ({
      ...ev,
      cfg: yaml.load(fs.readFileSync(path.join(ws, '_data', 'events', ev.id + '.yml'), 'utf8')),
    })),
  };
  const parsed = normalizeCourtMgt(embedded);
  assert.ok(parsed);
  assert.equal(parsed.courts.length, 3);
  assert.equal(parsed.events.length, 2);
});

test('rejects missing schedule courts or unbound event configs during verify', (t) => {
  const ws = makeTempWorkspace(t);
  fs.writeFileSync(
    path.join(ws, '_data', 'events', 'ev-x.yml'),
    yaml.dump({ name: 'Event X', groups: { A: ['A', 'B'] }, rules: { advance: 1 } }),
    'utf8'
  );
  fs.writeFileSync(
    path.join(ws, '_data', 'schedules', 'sched-x.json'),
    JSON.stringify({ courts: [1, 5], rows: [] }),
    'utf8'
  );

  // Court 5 is in sched-x.json but omitted from courts -> rejected
  assert.throws(
    () => buildCourtMgtConfig(
      { id: 'cm-x', schedule: 'sched-x', courts: [1], events: [{ id: 'ev-x', short: 'X' }] },
      { repoRoot: ws }
    ),
    /uses Court 5, which is missing/
  );

  // Valid config written without binding ev-x -> verify catches missing court_mgt on ev-x.yml
  const built = buildCourtMgtConfig(
    { id: 'cm-x', schedule: 'sched-x', courts: [1, 5], events: [{ id: 'ev-x', short: 'X' }] },
    { repoRoot: ws }
  );
  fs.writeFileSync(path.join(ws, '_data', 'courts', 'cm-x.yml'), yaml.dump(built.config), 'utf8');
  assert.throws(() => verifyCourtMgt('cm-x', { repoRoot: ws }), /expected "cm-x"/);
});

test('verifies existing 2026-1122 court management config and page read-only', () => {
  const repoRoot = path.resolve(__dirname, '../..');
  const report = verifyCourtMgt('2026-1122', {
    repoRoot,
    pagePath: '2026/mgt/court_1122.md',
  });
  assert.equal(report.courtCount, 13);
  assert.equal(report.eventIds.length, 4);
  assert.equal(report.schedule, '2026-doubles');
});
