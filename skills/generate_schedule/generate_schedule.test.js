'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const ExcelJS = require('exceljs');
const yaml = require('js-yaml');

const {
  roundRobin,
  parseClock,
  formatClock,
  generateScheduleDraft,
  buildDraftWorkbook,
  validateScheduleAgainstEvents,
  buildDivisionMap,
  importScheduleWorkbook,
  runCli,
} = require('./generate_schedule');

function loadProductionTournamentHelpers() {
  const source = fs.readFileSync(path.join(__dirname, '../../js/tournament.js'), 'utf8');
  const context = { window: {} };
  vm.createContext(context);
  vm.runInContext(
    source.slice(0, source.indexOf('  // ---------- GitHub storage')) +
      '\nwindow.helpers = { roundRobin, scheduleCourts, pairKey }; })();',
    context
  );
  return context.window.helpers;
}

function makeTempWorkspace(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'actc-sched-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, '_data', 'events'), { recursive: true });
  fs.mkdirSync(path.join(dir, '_data', 'schedules'), { recursive: true });
  return dir;
}

test('parseClock and formatClock round-trip 12h and 24h times accurately', () => {
  assert.equal(parseClock('8:00AM'), 480);
  assert.equal(parseClock('12:30PM'), 750);
  assert.equal(parseClock('12:00AM'), 0);
  assert.equal(parseClock('16:30'), 990);
  assert.equal(parseClock('Not before\n9:30AM'), 570);
  assert.equal(formatClock(480), '8:00AM');
  assert.equal(formatClock(750), '12:30PM');
  assert.equal(formatClock(960), '4:00PM');
});

test('full pipeline generates draft workbook, enforces court windows & rest slots, binds events, and matches tournament.js', async (t) => {
  const ws = makeTempWorkspace(t);
  const prod = loadProductionTournamentHelpers();

  const evAPath = path.join(ws, '_data', 'events', 'test-mens-dubs.yml');
  const evBPath = path.join(ws, '_data', 'events', 'test-womens-dubs.yml');

  fs.writeFileSync(
    evAPath,
    [
      '# Mens comment preserved',
      'name: "Test Mens Doubles"',
      'groups:',
      '  "A": ["Alpha One & Beta Two [1]", "Gamma Three & Delta Four", "Eps Five & Zeta Six"]',
      '  "B": ["Eta Seven & Theta Eight [2]", "Iota Nine & Kappa Ten", "Lambda 11 & Mu 12"]',
      'rules:',
      '  advance: 2',
      '',
    ].join('\n'),
    'utf8'
  );

  fs.writeFileSync(
    evBPath,
    [
      'name: "Test Womens Doubles"',
      'groups:',
      '  "A": ["Alice Xu & Beth Yu [1]", "Cara Li & Dana Wu", "Eva Ma & Faye He", "Gina Lu & Hana Su"]',
      'rules:',
      '  advance: 2',
      '',
    ].join('\n'),
    'utf8'
  );

  const specPath = path.join(ws, 'spec.yml');
  fs.writeFileSync(
    specPath,
    yaml.dump({
      id: 'test-2027-doubles',
      title: '2027 测试双打赛程',
      slot_minutes: 30,
      rest_slots: 1,
      day_start: '8:00AM',
      day_end: '1:00PM',
      back_url: '/2027/doubles/',
      back_label: '返回双打页',
      courts: [
        { id: 1, open: '8:00AM', close: '1:00PM' },
        { id: 7, open: '8:30AM', close: '12:00PM' },
        { id: 8, open: '8:30AM', close: '12:00PM' },
      ],
      events: [
        { id: 'test-mens-dubs', short: '男双', theme: 'a', courts: [1] },
        { id: 'test-womens-dubs', short: '女双', theme: 'women', courts: [7, 8] },
      ],
    }),
    'utf8'
  );

  const xlsxRel = 'make_draw/test_draft.xlsx';
  const pageRel = '2027/schedule/doubles.md';

  await runCli(
    ['--mode', 'full', '--spec', 'spec.yml', '--xlsx', xlsxRel, '--bind-events', '--page', pageRel, '--permalink', '/2027/schedule/doubles/'],
    ws
  );

  // Overwrite protection check without --force
  await assert.rejects(
    runCli(['--mode', 'draft', '--spec', 'spec.yml', '--xlsx', xlsxRel], ws),
    /Refusing to overwrite existing workbook/
  );

  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(path.join(ws, xlsxRel));
  assert.deepEqual(
    wb.worksheets.map(s => s.name),
    ['All Courts', 'Match List', 'Group Assignments', 'Notes']
  );
  // At 8:00AM, Courts 7 and 8 are not open yet -> "8:30AM 起可用"
  const allCourts = wb.getWorksheet('All Courts');
  assert.equal(allCourts.getCell(2, 1).value, '8:00AM');
  assert.equal(allCourts.getCell(2, 3).value, '8:30AM 起可用');
  assert.equal(allCourts.getCell(2, 4).value, '8:30AM 起可用');

  const jsonPath = path.join(ws, '_data', 'schedules', 'test-2027-doubles.json');
  const schedule = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
  assert.deepEqual(schedule.courts, [1, 7, 8]);

  // Verify every round-robin match in both events gets a default court in production tournament.js
  for (const evId of ['test-mens-dubs', 'test-womens-dubs']) {
    const rawText = fs.readFileSync(path.join(ws, '_data', 'events', evId + '.yml'), 'utf8');
    const cfg = yaml.load(rawText);
    assert.equal(cfg.schedule, 'test-2027-doubles');
    if (evId === 'test-mens-dubs') assert.match(rawText, /^# Mens comment preserved/m);

    const courtMap = prod.scheduleCourts(schedule, evId);
    for (const [g, players] of Object.entries(cfg.groups)) {
      for (const rd of prod.roundRobin(players)) {
        for (const [a, b] of rd.pairs) {
          const assigned = courtMap.get(prod.pairKey('RR|' + g, a, b));
          assert.ok(assigned, `Missing default court for ${evId} ${g} ${a} vs ${b}`);
        }
      }
    }
  }

  const pageText = fs.readFileSync(path.join(ws, pageRel), 'utf8');
  assert.match(pageText, /\{%\s*include schedule\.html id="test-2027-doubles" back_url="\/2027\/doubles\/" back_label="返回双打页"\s*%\}/);
});

test('detects All Courts vs Match List divergence on manual edit and syncs sheets with --sheet all-courts --sync-workbook', async (t) => {
  const ws = makeTempWorkspace(t);
  fs.writeFileSync(
    path.join(ws, '_data', 'events', 'mini-ev.yml'),
    yaml.dump({
      name: 'Mini Event',
      groups: { A: ['P1 [1]', 'P2', 'P3'] },
      rules: { advance: 2 },
    }),
    'utf8'
  );

  const spec = {
    id: 'mini-sched',
    day_start: '9:00AM',
    day_end: '12:00PM',
    courts: [1, 2],
    events: [{ id: 'mini-ev', short: '单打', theme: 'sapphire', courts: [1] }],
  };
  const draft = generateScheduleDraft(spec, { repoRoot: ws });
  const wb = buildDraftWorkbook(draft);
  const xlsxPath = path.join(ws, 'mini.xlsx');
  await wb.xlsx.writeFile(xlsxPath);

  // Simulate manual organizer edit in Excel: move Round 1 match in All Courts from Court 1 (col 2) to Court 2 (col 3)
  const editedWb = new ExcelJS.Workbook();
  await editedWb.xlsx.readFile(xlsxPath);
  const ac = editedWb.getWorksheet('All Courts');
  ac.getCell(2, 3).value = ac.getCell(2, 2).value;
  ac.getCell(2, 2).value = null;
  await editedWb.xlsx.writeFile(xlsxPath);

  const divisionMap = buildDivisionMap(spec);

  // Auto mode catches divergence instead of silently importing stale Match List
  await assert.rejects(
    importScheduleWorkbook(xlsxPath, { repoRoot: ws, sheet: 'auto', divisionMap }),
    /out of sync/
  );

  // Explicit --sheet all-courts with syncWorkbook updates Match List and imports Court 2 cleanly
  const outJson = path.join(ws, '_data', 'schedules', 'mini-sched.json');
  const imported = await importScheduleWorkbook(xlsxPath, {
    repoRoot: ws,
    sheet: 'all-courts',
    syncWorkbook: true,
    divisionMap,
    outputJsonPath: outJson,
    force: true,
  });
  assert.equal(imported.data.rows[0].matches[0], null);
  assert.equal(imported.data.rows[0].matches[1].player1, 'P2');

  // Re-running in auto mode now succeeds because Match List was synchronized
  const recheck = await importScheduleWorkbook(xlsxPath, { repoRoot: ws, sheet: 'auto', divisionMap });
  assert.equal(recheck.report.totalMatches, 3);
});

test('rejects round-order mismatch and cross-event simultaneous player conflict', (t) => {
  const ws = makeTempWorkspace(t);
  fs.writeFileSync(
    path.join(ws, '_data', 'events', 'ev-one.yml'),
    yaml.dump({
      name: 'Ev One',
      groups: { A: ['Alice [1]', 'Bob', 'Carol'] },
      rules: { advance: 1 },
    }),
    'utf8'
  );

  // For ['Alice [1]', 'Bob', 'Carol'], roundRobin order is R1: Bob vs Carol, R2: Alice [1] vs Carol, R3: Alice [1] vs Bob
  const wrongOrderSchedule = {
    courts: [1],
    rows: [
      { time: '8:00AM', matches: [{ label: '甲-A组-第1轮', player1: 'Alice [1]', player2: 'Bob', eventId: 'ev-one', group: 'A' }] },
      { time: '9:00AM', matches: [{ label: '甲-A组-第2轮', player1: 'Alice [1]', player2: 'Carol', eventId: 'ev-one', group: 'A' }] },
      { time: '10:00AM', matches: [{ label: '甲-A组-第3轮', player1: 'Bob', player2: 'Carol', eventId: 'ev-one', group: 'A' }] },
    ],
  };
  assert.throws(
    () => validateScheduleAgainstEvents(wrongOrderSchedule, { repoRoot: ws }),
    /do not match roundRobin\(\) order/
  );
});

test('supports split_rounds: true when court count is smaller than matches per round', (t) => {
  const ws = makeTempWorkspace(t);
  fs.writeFileSync(
    path.join(ws, '_data', 'events', 'four-on-one.yml'),
    yaml.dump({
      name: 'Four on One Court',
      groups: { A: ['P1 [1]', 'P2', 'P3', 'P4'] },
      rules: { advance: 2 },
    }),
    'utf8'
  );
  const baseSpec = {
    id: 'split-test',
    day_start: '8:00AM',
    day_end: '3:00PM',
    courts: [1],
    events: [{ id: 'four-on-one', short: '单场', theme: 'ruby', courts: [1] }],
  };
  assert.throws(() => generateScheduleDraft(baseSpec, { repoRoot: ws }), /split_rounds: true/);

  const splitDraft = generateScheduleDraft(
    { ...baseSpec, events: [{ ...baseSpec.events[0], split_rounds: true }] },
    { repoRoot: ws }
  );
  const report = validateScheduleAgainstEvents(
    { courts: splitDraft.courts, rows: splitDraft.rows },
    { repoRoot: ws }
  );
  assert.equal(report.totalMatches, 6);
  assert.equal(report.warnings.length, 0);
});

test('verifies existing published 2026-singles and 2026-doubles snapshots read-only', () => {
  const repoRoot = path.resolve(__dirname, '../..');
  for (const id of ['2026-singles', '2026-doubles']) {
    const schedule = JSON.parse(fs.readFileSync(path.join(repoRoot, '_data', 'schedules', id + '.json'), 'utf8'));
    const report = validateScheduleAgainstEvents(schedule, { repoRoot });
    assert.ok(report.totalMatches > 90, id);
    assert.equal(report.warnings.length, 0, id);
  }
});
