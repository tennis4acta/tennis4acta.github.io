'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { parseArgs } = require('node:util');
const yaml = require('js-yaml');

const VALID_THEMES = new Set(['a', 'sapphire', 'ruby', 'women']);

function validateIdSlug(id, label) {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(String(id || ''))) {
    throw new Error(`${label} must use lowercase letters, digits, and hyphens: ${id}`);
  }
}

function normalizeCourtId(raw) {
  const s = String(raw == null ? '' : raw).trim().replace(/\s+/g, ' ');
  if (!s) return '';
  const m = /^(?:court\s*)?0*(\d+)\s*(?:号场?|场)?$/i.exec(s);
  return m ? String(+m[1]) : s;
}

function upsertTopLevelYamlScalar(filePath, key, value) {
  const original = fs.readFileSync(filePath, 'utf8');
  const eol = original.includes('\r\n') ? '\r\n' : '\n';
  const lines = original.split(/\r?\n/);
  const serialized = `${key}: ${JSON.stringify(String(value))}`;
  const keyRe = new RegExp(`^${key}\\s*:`);
  const existingIdx = lines.findIndex(line => keyRe.test(line));
  if (existingIdx !== -1) {
    lines[existingIdx] = serialized;
    fs.writeFileSync(filePath, lines.join(eol), 'utf8');
    return;
  }
  const rulesIdx = lines.findIndex(line => /^rules\s*:/.test(line));
  if (rulesIdx !== -1) {
    lines.splice(rulesIdx, 0, serialized);
  } else {
    if (lines.length && lines[lines.length - 1] === '') lines.splice(lines.length - 1, 0, serialized);
    else lines.push(serialized, '');
  }
  fs.writeFileSync(filePath, lines.join(eol), 'utf8');
}

function loadStructuredFile(filePath) {
  const content = fs.readFileSync(filePath, 'utf8');
  return filePath.toLowerCase().endsWith('.json') ? JSON.parse(content) : yaml.load(content);
}

function parseCourtsArg(courtsArg) {
  if (!courtsArg) return [];
  return String(courtsArg)
    .split(',')
    .map(s => s.trim())
    .filter(Boolean)
    .map(token => {
      const idx = token.indexOf('=');
      if (idx > 0) {
        return { id: token.slice(0, idx).trim(), note: token.slice(idx + 1).trim() };
      }
      return { id: token, note: '' };
    });
}

function parseEventsArg(eventsArg) {
  if (!eventsArg) return [];
  return String(eventsArg)
    .split(',')
    .map(s => s.trim())
    .filter(Boolean)
    .map(token => {
      const [id = '', short = '', theme = 'a', url = '', label = ''] = token.split('|').map(x => x.trim());
      if (!id) throw new Error(`Invalid --events token: "${token}"`);
      return { id, short, theme: theme || 'a', url, label };
    });
}

function buildCourtMgtConfig(rawInput, options = {}) {
  const repoRoot = options.repoRoot || process.cwd();
  const eventsDir = options.eventsDir || path.join(repoRoot, '_data', 'events');
  const schedulesDir = options.schedulesDir || path.join(repoRoot, '_data', 'schedules');

  const id = String(rawInput.id || '').trim();
  validateIdSlug(id, 'Court management id');

  const schedule = rawInput.schedule ? String(rawInput.schedule).trim() : '';
  let scheduleObj = null;
  if (schedule) {
    validateIdSlug(schedule, 'Schedule id');
    const schedPath = path.join(schedulesDir, schedule + '.json');
    if (!fs.existsSync(schedPath)) {
      throw new Error(`Referenced schedule file not found: ${schedPath}`);
    }
    scheduleObj = JSON.parse(fs.readFileSync(schedPath, 'utf8'));
  }

  let rawCourts = Array.isArray(rawInput.courts) && rawInput.courts.length
    ? rawInput.courts
    : scheduleObj && Array.isArray(scheduleObj.courts)
      ? scheduleObj.courts.map(c => ({ id: String(c), note: '' }))
      : [];
  if (!rawCourts.length) {
    throw new Error('At least one court is required (provide courts in spec/--courts or via --schedule).');
  }

  const seenCourts = new Set();
  const courts = rawCourts.map(item => {
    const obj = item && typeof item === 'object' ? item : { id: item };
    const normId = normalizeCourtId(obj.id);
    if (!normId) throw new Error('Court id cannot be empty.');
    if (seenCourts.has(normId)) throw new Error(`Duplicate court id: ${normId}`);
    seenCourts.add(normId);
    const inferredNote = obj.note != null && String(obj.note).trim() !== ''
      ? String(obj.note).trim()
      : obj.open && obj.close
        ? `${obj.open}–${obj.close}`
        : '';
    const entry = { id: normId };
    if (inferredNote) entry.note = inferredNote;
    return entry;
  });

  if (scheduleObj && Array.isArray(scheduleObj.courts)) {
    for (const sc of scheduleObj.courts) {
      const normSc = normalizeCourtId(sc);
      if (!seenCourts.has(normSc)) {
        throw new Error(`Schedule "${schedule}" uses Court ${normSc}, which is missing from courts list.`);
      }
    }
  }

  if (!Array.isArray(rawInput.events) || !rawInput.events.length) {
    throw new Error('At least one linked event is required.');
  }
  const seenEvents = new Set();
  const events = rawInput.events.map(item => {
    const obj = typeof item === 'string' ? { id: item } : item;
    if (!obj || !obj.id) throw new Error('Each event entry requires an id.');
    const evId = String(obj.id).trim();
    validateIdSlug(evId, 'Event id');
    if (seenEvents.has(evId)) throw new Error(`Duplicate event id: ${evId}`);
    seenEvents.add(evId);

    const evPath = path.join(eventsDir, evId + '.yml');
    if (!fs.existsSync(evPath)) throw new Error(`Event config not found: ${evPath}`);
    const evCfg = yaml.load(fs.readFileSync(evPath, 'utf8')) || {};

    const label = String(obj.label || evCfg.name || evId).trim();
    const short = String(obj.short || label).trim();
    const theme = String(obj.theme || 'a').trim();
    if (!VALID_THEMES.has(theme)) {
      throw new Error(`Invalid theme "${theme}" for ${evId}; expected one of a, sapphire, ruby, women.`);
    }
    const entry = { id: evId, label, short, theme };
    if (obj.url) entry.url = String(obj.url).trim();
    return entry;
  });

  const config = {
    title: String(rawInput.title || `${id} 球场管理`).trim(),
  };
  if (rawInput.date_text) config.date_text = String(rawInput.date_text).trim();
  if (rawInput.back_url) {
    config.back_url = String(rawInput.back_url).trim();
    config.back_label = String(rawInput.back_label || '返回赛事页').trim();
  }
  if (schedule) {
    config.schedule = schedule;
    if (rawInput.schedule_url) {
      config.schedule_url = String(rawInput.schedule_url).trim();
      config.schedule_label = String(rawInput.schedule_label || '查看赛程').trim();
    }
  }
  config.courts = courts;
  config.events = events;

  return { id, config };
}

function serializeCourtMgtYaml(config) {
  const lines = [];
  const q = v => JSON.stringify(String(v));
  lines.push(`title: ${q(config.title)}`);
  if (config.date_text) lines.push(`date_text: ${q(config.date_text)}`);
  if (config.back_url) {
    lines.push(`back_url: ${q(config.back_url)}`);
    lines.push(`back_label: ${q(config.back_label || '返回赛事页')}`);
  }
  if (config.schedule) {
    lines.push(`schedule: ${q(config.schedule)}`);
    if (config.schedule_url) {
      lines.push(`schedule_url: ${q(config.schedule_url)}`);
      lines.push(`schedule_label: ${q(config.schedule_label || '查看赛程')}`);
    }
  }
  lines.push('courts:');
  for (const c of config.courts) {
    lines.push(`  - id: ${q(c.id)}`);
    if (c.note) lines.push(`    note: ${q(c.note)}`);
  }
  lines.push('events:');
  for (const ev of config.events) {
    lines.push(`  - id: ${q(ev.id)}`);
    lines.push(`    label: ${q(ev.label)}`);
    lines.push(`    short: ${q(ev.short)}`);
    lines.push(`    theme: ${q(ev.theme)}`);
    if (ev.url) lines.push(`    url: ${q(ev.url)}`);
  }
  lines.push('');
  return lines.join('\n');
}

function renderCourtMgtPageMarkdown(opts) {
  validateIdSlug(opts.id, 'Court management id');
  const lines = [
    '---',
    'layout: page',
    `title: ${JSON.stringify(opts.title || '球场实时管理')}`,
    `description: ${JSON.stringify(opts.description || '实时球场使用状态与分配')}`,
  ];
  if (opts.permalink) lines.push(`permalink: ${opts.permalink}`);
  if (opts.internal !== false) lines.push('robots: noindex, nofollow');
  lines.push('wide: true', '---', '', `{% include court_mgt.html id=${JSON.stringify(opts.id)} %}`, '');
  return lines.join('\n');
}

function verifyCourtMgt(id, options = {}) {
  validateIdSlug(id, 'Court management id');
  const repoRoot = options.repoRoot || process.cwd();
  const courtsDir = options.courtsDir || path.join(repoRoot, '_data', 'courts');
  const eventsDir = options.eventsDir || path.join(repoRoot, '_data', 'events');
  const schedulesDir = options.schedulesDir || path.join(repoRoot, '_data', 'schedules');
  const requireBinding = options.requireEventBinding !== false;

  const ymlPath = path.join(courtsDir, id + '.yml');
  if (!fs.existsSync(ymlPath)) throw new Error(`Court management config not found: ${ymlPath}`);
  const raw = yaml.load(fs.readFileSync(ymlPath, 'utf8'));
  if (!raw || typeof raw !== 'object') throw new Error(`Invalid YAML object in ${ymlPath}`);

  if (!Array.isArray(raw.courts) || !raw.courts.length) {
    throw new Error(`${ymlPath} must define non-empty courts.`);
  }
  const seenCourts = new Set();
  for (const item of raw.courts) {
    const cId = normalizeCourtId(item && typeof item === 'object' ? item.id : item);
    if (!cId || seenCourts.has(cId)) {
      throw new Error(`Invalid or duplicate court "${cId}" in ${ymlPath}.`);
    }
    seenCourts.add(cId);
  }

  if (raw.schedule) {
    const schedPath = path.join(schedulesDir, raw.schedule + '.json');
    if (!fs.existsSync(schedPath)) throw new Error(`Schedule file missing: ${schedPath}`);
    const sched = JSON.parse(fs.readFileSync(schedPath, 'utf8'));
    for (const sc of sched.courts || []) {
      const normSc = normalizeCourtId(sc);
      if (!seenCourts.has(normSc)) {
        throw new Error(`${ymlPath} is missing Court ${normSc} used by schedule "${raw.schedule}".`);
      }
    }
  }

  if (!Array.isArray(raw.events) || !raw.events.length) {
    throw new Error(`${ymlPath} must define non-empty events.`);
  }
  for (const ev of raw.events) {
    if (!ev || !ev.id) throw new Error(`Event entry missing id in ${ymlPath}.`);
    const evPath = path.join(eventsDir, ev.id + '.yml');
    if (!fs.existsSync(evPath)) throw new Error(`Linked event config missing: ${evPath}`);
    const evCfg = yaml.load(fs.readFileSync(evPath, 'utf8')) || {};
    if (requireBinding && evCfg.court_mgt !== id) {
      throw new Error(`Event ${ev.id}.yml has court_mgt=${JSON.stringify(evCfg.court_mgt || null)}, expected "${id}".`);
    }
    if (raw.schedule && evCfg.schedule && evCfg.schedule !== raw.schedule) {
      throw new Error(`Event ${ev.id}.yml schedule "${evCfg.schedule}" conflicts with court_mgt schedule "${raw.schedule}".`);
    }
  }

  if (options.pagePath) {
    const fullPage = path.resolve(repoRoot, options.pagePath);
    if (!fs.existsSync(fullPage)) throw new Error(`Management page not found: ${fullPage}`);
    const md = fs.readFileSync(fullPage, 'utf8');
    const incRe = new RegExp(`\\{%[-\\s]*include\\s+court_mgt\\.html\\s+id=["']${id}["']`);
    if (!incRe.test(md)) {
      throw new Error(`Management page ${fullPage} does not include court_mgt.html with id="${id}".`);
    }
  }

  return {
    id,
    courtCount: seenCourts.size,
    eventIds: raw.events.map(e => e.id),
    schedule: raw.schedule || null,
  };
}

async function runCli(argv = process.argv.slice(2), repoRoot = process.cwd()) {
  const { values } = parseArgs({
    args: argv,
    options: {
      mode: { type: 'string', default: 'generate' },
      spec: { type: 'string' },
      id: { type: 'string' },
      title: { type: 'string' },
      'date-text': { type: 'string' },
      schedule: { type: 'string' },
      'schedule-url': { type: 'string' },
      'schedule-label': { type: 'string' },
      'back-url': { type: 'string' },
      'back-label': { type: 'string' },
      courts: { type: 'string' },
      events: { type: 'string' },
      output: { type: 'string' },
      page: { type: 'string' },
      'page-title': { type: 'string' },
      description: { type: 'string' },
      permalink: { type: 'string' },
      public: { type: 'boolean', default: false },
      'no-bind-events': { type: 'boolean', default: false },
      force: { type: 'boolean', default: false },
    },
    strict: true,
  });

  const specObj = values.spec ? loadStructuredFile(path.resolve(repoRoot, values.spec)) : {};
  const id = values.id || specObj.court_mgt_id || specObj.id || '';

  if (values.mode === 'verify') {
    if (!id) throw new Error('--id <court-mgt-id> is required for --mode verify.');
    const report = verifyCourtMgt(id, {
      repoRoot,
      pagePath: values.page,
      requireEventBinding: !values['no-bind-events'],
    });
    console.log(`Verified court management "${id}": ${report.courtCount} courts, ${report.eventIds.length} linked events.`);
    return report;
  }

  if (values.mode !== 'generate') {
    throw new Error(`Invalid --mode "${values.mode}". Expected generate or verify.`);
  }

  const mergedInput = {
    ...specObj,
    id,
    title: values.title || specObj.court_mgt_title || specObj.title,
    date_text: values['date-text'] || specObj.date_text,
    schedule: values.schedule || specObj.schedule || (specObj.id && fs.existsSync(path.join(repoRoot, '_data', 'schedules', specObj.id + '.json')) ? specObj.id : ''),
    schedule_url: values['schedule-url'] || specObj.schedule_url,
    schedule_label: values['schedule-label'] || specObj.schedule_label,
    back_url: values['back-url'] || specObj.back_url,
    back_label: values['back-label'] || specObj.back_label,
    courts: values.courts ? parseCourtsArg(values.courts) : specObj.courts,
    events: values.events ? parseEventsArg(values.events) : specObj.events,
  };

  const built = buildCourtMgtConfig(mergedInput, { repoRoot });
  const outPath = values.output
    ? path.resolve(repoRoot, values.output)
    : path.join(repoRoot, '_data', 'courts', built.id + '.yml');

  if (fs.existsSync(outPath) && !values.force) {
    throw new Error(`Refusing to overwrite existing court management config: ${outPath} (pass --force to overwrite).`);
  }

  await fsp.mkdir(path.dirname(outPath), { recursive: true });
  await fsp.writeFile(outPath, serializeCourtMgtYaml(built.config), 'utf8');

  if (!values['no-bind-events']) {
    for (const ev of built.config.events) {
      upsertTopLevelYamlScalar(path.join(repoRoot, '_data', 'events', ev.id + '.yml'), 'court_mgt', built.id);
    }
  }

  if (values.page) {
    const pagePath = path.resolve(repoRoot, values.page);
    if (fs.existsSync(pagePath) && !values.force) {
      throw new Error(`Refusing to overwrite existing page: ${pagePath} (pass --force to overwrite).`);
    }
    const md = renderCourtMgtPageMarkdown({
      id: built.id,
      title: values['page-title'] || built.config.title,
      description: values.description || '实时球场使用状态与球场分配',
      permalink: values.permalink || '',
      internal: !values.public,
    });
    await fsp.mkdir(path.dirname(pagePath), { recursive: true });
    await fsp.writeFile(pagePath, md, 'utf8');
  }

  const report = verifyCourtMgt(built.id, {
    repoRoot,
    courtsDir: path.dirname(outPath),
    pagePath: values.page,
    requireEventBinding: !values['no-bind-events'],
  });
  console.log(`Generated court management "${built.id}" (${report.courtCount} courts, ${report.eventIds.length} events) -> ${outPath}`);
  return { id: built.id, outPath, config: built.config, report };
}

module.exports = {
  normalizeCourtId,
  upsertTopLevelYamlScalar,
  buildCourtMgtConfig,
  serializeCourtMgtYaml,
  renderCourtMgtPageMarkdown,
  verifyCourtMgt,
  runCli,
};

if (require.main === module) {
  runCli().catch(err => {
    console.error(err.message || err);
    process.exitCode = 1;
  });
}
