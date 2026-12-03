'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { parseArgs } = require('node:util');
const ExcelJS = require('exceljs');
const yaml = require('js-yaml');

const MATCH_LIST_HEADERS = ['开始（估计）', '结束（估计）', '场地', '项目', '小组', '轮次', '球员 1', '球员 2'];
const GROUP_SHEET_HEADERS = ['项目', '小组', '参赛数', '轮数', '场数', '分配场地', '时段范围'];
const VALID_THEMES = new Set(['a', 'sapphire', 'ruby', 'women']);
const AVAILABILITY_NOTE_RE = /^(?:(?:\d{1,2}:\d{2}(?:AM|PM)?\s*)?起可用|场地已关闭)$/i;

const THEME_FILLS = {
  a: 'FFE8F1FA',
  sapphire: 'FFE6F4FF',
  ruby: 'FFFCEBF0',
  women: 'FFF3EAF8',
};

function roundRobin(players) {
  const list = players.slice();
  if (list.length % 2) list.push(null);
  const n = list.length;
  const rounds = [];
  let arr = list.map((_, i) => i);
  for (let r = 0; r < n - 1; r++) {
    const pairs = [];
    let bye = null;
    for (let i = 0; i < n / 2; i++) {
      const x = arr[i];
      const y = arr[n - 1 - i];
      if (list[x] === null) bye = list[y];
      else if (list[y] === null) bye = list[x];
      else pairs.push(x < y ? [list[x], list[y]] : [list[y], list[x]]);
    }
    rounds.push({ pairs, bye });
    arr = [arr[0], arr[n - 1]].concat(arr.slice(1, n - 1));
  }
  return rounds;
}

function parseClock(raw) {
  if (raw == null || raw === '') return null;
  const text = String(raw).trim();
  const tokenMatch = /(\d{1,2}):(\d{2})\s*(AM|PM)?/i.exec(text);
  if (!tokenMatch) throw new Error('Invalid time string: ' + raw);
  let hours = Number(tokenMatch[1]);
  const minutes = Number(tokenMatch[2]);
  const meridiem = tokenMatch[3] ? tokenMatch[3].toUpperCase() : '';
  if (minutes < 0 || minutes > 59) throw new Error('Invalid minutes in time: ' + raw);
  if (meridiem) {
    if (hours < 1 || hours > 12) throw new Error('Invalid 12-hour clock time: ' + raw);
    hours = (hours % 12) + (meridiem === 'PM' ? 12 : 0);
  } else if (hours < 0 || hours > 24 || (hours === 24 && minutes > 0)) {
    throw new Error('Invalid 24-hour clock time: ' + raw);
  }
  return hours * 60 + minutes;
}

function formatClock(totalMinutes) {
  if (!Number.isFinite(totalMinutes) || totalMinutes < 0) {
    throw new Error('Invalid minute offset: ' + totalMinutes);
  }
  const normalized = totalMinutes % (24 * 60);
  const h24 = Math.floor(normalized / 60);
  const mins = normalized % 60;
  const meridiem = h24 >= 12 ? 'PM' : 'AM';
  const h12 = h24 % 12 || 12;
  return `${h12}:${String(mins).padStart(2, '0')}${meridiem}`;
}

function normalizeCourtNumber(raw) {
  const s = String(raw == null ? '' : raw).trim();
  const m = /^(?:court\s*)?0*(\d+)\s*(?:号场地?|场地?|场)?$/i.exec(s);
  if (!m) throw new Error('Court ID must be a positive integer (e.g. 1 or "Court 1"): ' + raw);
  const num = Number(m[1]);
  if (!Number.isSafeInteger(num) || num < 1) throw new Error('Court ID must be >= 1: ' + raw);
  return num;
}

function individualKeys(participant) {
  const withoutSeed = String(participant || '').replace(/\s*\[\d+\]\s*$/u, '').trim();
  return withoutSeed
    .split(/\s*&\s*/u)
    .map(part => part.trim().toLowerCase().replace(/\s+/g, ' '))
    .filter(Boolean);
}

function pairSortKey(a, b) {
  return [String(a), String(b)].sort().join('\u0000');
}

function validateIdSlug(id, label) {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(String(id || ''))) {
    throw new Error(`${label} must use lowercase letters, digits, and hyphens: ${id}`);
  }
}

function cellText(cell) {
  const value = cell ? cell.value : null;
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') return String(value);
  if (typeof value === 'string') return value.replace(/\r\n?/g, '\n').trim() || null;
  if (value && Array.isArray(value.richText)) {
    return value.richText.map(part => part.text).join('').replace(/\r\n?/g, '\n').trim() || null;
  }
  throw new Error(`Unsupported cell value at ${cell.address}; use plain text rather than formulas.`);
}

function loadStructuredFile(filePath) {
  const content = fs.readFileSync(filePath, 'utf8');
  return filePath.toLowerCase().endsWith('.json') ? JSON.parse(content) : yaml.load(content);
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

function normalizeSpec(rawSpec, repoRoot) {
  if (!rawSpec || typeof rawSpec !== 'object') throw new Error('Schedule spec must be an object.');
  const slotMinutes = rawSpec.slot_minutes == null ? 30 : Number(rawSpec.slot_minutes);
  if (!Number.isInteger(slotMinutes) || slotMinutes < 5 || slotMinutes > 240) {
    throw new Error('slot_minutes must be an integer between 5 and 240.');
  }
  const restSlots = rawSpec.rest_slots == null ? 1 : Number(rawSpec.rest_slots);
  if (!Number.isInteger(restSlots) || restSlots < 0) {
    throw new Error('rest_slots must be a non-negative integer.');
  }
  if (!Array.isArray(rawSpec.courts) || !rawSpec.courts.length) {
    throw new Error('Spec must define a non-empty courts array.');
  }
  const defaultOpen = rawSpec.day_start ? parseClock(rawSpec.day_start) : null;
  const defaultClose = rawSpec.day_end ? parseClock(rawSpec.day_end) : null;

  const seenCourts = new Set();
  const courts = rawSpec.courts.map(item => {
    const obj = item && typeof item === 'object' ? item : { id: item };
    const id = normalizeCourtNumber(obj.id);
    if (seenCourts.has(id)) throw new Error('Duplicate court in spec: ' + id);
    seenCourts.add(id);
    const open = obj.open ? parseClock(obj.open) : defaultOpen;
    const close = obj.close ? parseClock(obj.close) : defaultClose;
    if (open == null || close == null) {
      throw new Error(`Court ${id} requires open/close times (or top-level day_start/day_end).`);
    }
    if (close <= open) throw new Error(`Court ${id} close time must be after open time.`);
    return { id, open, close };
  }).sort((a, b) => a.id - b.id);

  const dayStart = defaultOpen != null ? defaultOpen : Math.min(...courts.map(c => c.open));
  const dayEnd = defaultClose != null ? defaultClose : Math.max(...courts.map(c => c.close));
  if (dayEnd <= dayStart) throw new Error('day_end must be after day_start.');

  if (!Array.isArray(rawSpec.events) || !rawSpec.events.length) {
    throw new Error('Spec must define a non-empty events array.');
  }
  const seenEventIds = new Set();
  const seenShorts = new Set();
  const events = rawSpec.events.map(ev => {
    if (!ev || typeof ev !== 'object' || !ev.id) throw new Error('Each spec event requires an id.');
    const id = String(ev.id).trim();
    validateIdSlug(id, 'Event id');
    if (seenEventIds.has(id)) throw new Error('Duplicate event id in spec: ' + id);
    seenEventIds.add(id);

    const eventPath = ev.file
      ? path.resolve(repoRoot, ev.file)
      : path.join(repoRoot, '_data', 'events', id + '.yml');
    if (!fs.existsSync(eventPath)) throw new Error('Event config not found: ' + eventPath);
    const cfg = yaml.load(fs.readFileSync(eventPath, 'utf8'));
    if (!cfg || !cfg.groups || typeof cfg.groups !== 'object' || !Object.keys(cfg.groups).length) {
      throw new Error(`Event ${id} has no round-robin groups to schedule.`);
    }

    const short = String(ev.short || cfg.name || id).trim();
    if (!short || short.includes('-')) {
      throw new Error(`Event short label for ${id} must be non-empty and cannot contain "-": ${short}`);
    }
    if (seenShorts.has(short)) throw new Error('Duplicate event short label: ' + short);
    seenShorts.add(short);

    const theme = ev.theme ? String(ev.theme).trim() : 'a';
    if (!VALID_THEMES.has(theme)) {
      throw new Error(`Invalid theme "${theme}" for ${id}; expected one of a, sapphire, ruby, women.`);
    }

    const allowedCourts = Array.isArray(ev.courts) && ev.courts.length
      ? ev.courts.map(normalizeCourtNumber)
      : courts.map(c => c.id);
    for (const c of allowedCourts) {
      if (!seenCourts.has(c)) throw new Error(`Event ${id} references unknown court ${c}.`);
    }

    const startAfter = ev.start_after ? parseClock(ev.start_after) : dayStart;
    const endBefore = ev.end_before ? parseClock(ev.end_before) : dayEnd;
    return {
      id,
      short,
      label: String(ev.label || cfg.name || short),
      theme,
      courts: allowedCourts,
      splitRounds: Boolean(ev.split_rounds),
      startAfter,
      endBefore,
      eventPath,
      cfg,
    };
  });

  return {
    id: rawSpec.id ? String(rawSpec.id).trim() : '',
    title: String(rawSpec.title || '赛事球场赛程'),
    slotMinutes,
    restSlots,
    dayStart,
    dayEnd,
    courts,
    events,
  };
}

function generateScheduleDraft(rawSpec, options = {}) {
  const repoRoot = options.repoRoot || process.cwd();
  const spec = normalizeSpec(rawSpec, repoRoot);
  const slotTimes = [];
  for (let t = spec.dayStart; t + spec.slotMinutes <= spec.dayEnd; t += spec.slotMinutes) {
    slotTimes.push(t);
  }
  if (!slotTimes.length) throw new Error('No complete time slots fit between day_start and day_end.');

  const courtById = new Map(spec.courts.map((c, idx) => [c.id, { ...c, colIdx: idx }]));
  const tasks = [];
  spec.events.forEach((ev, evOrder) => {
    Object.entries(ev.cfg.groups).forEach(([groupName, players], groupOrder) => {
      if (!Array.isArray(players) || players.length < 2) {
        throw new Error(`Event ${ev.id} group ${groupName} needs at least 2 participants.`);
      }
      const rounds = roundRobin(players);
      const canSplit = ev.splitRounds || rounds.some(rd => rd.pairs.length > ev.courts.length);
      if (!ev.splitRounds) {
        rounds.forEach((rd, rIdx) => {
          if (rd.pairs.length > ev.courts.length) {
            throw new Error(
              `Event ${ev.id} group ${groupName} round ${rIdx + 1} has ${rd.pairs.length} simultaneous matches, ` +
              `but only ${ev.courts.length} court(s) are assigned to ${ev.id} (set split_rounds: true to allow splitting a round across slots).`
            );
          }
        });
      }
      tasks.push({
        key: `${ev.id}|${groupName}`,
        ev,
        evOrder,
        groupName,
        groupOrder,
        players,
        rounds,
        canSplit,
        nextRoundIdx: 0,
        pendingPairs: rounds[0].pairs.slice(),
        roundMaxSlot: -Infinity,
        lastCompletedRoundSlot: -Infinity,
        preferredCourts: null,
      });
    });
  });

  const grid = slotTimes.map(() => Array(spec.courts.length).fill(null));
  const playerSlots = new Map();
  const minGap = spec.restSlots + 1;

  function canPlayAtSlot(participants, slotIdx) {
    for (const person of participants) {
      const used = playerSlots.get(person);
      if (!used) continue;
      for (const prev of used) {
        if (Math.abs(slotIdx - prev) < minGap) return false;
      }
    }
    return true;
  }

  function availableCourtsForTask(task, slotIdx) {
    const start = slotTimes[slotIdx];
    const end = start + spec.slotMinutes;
    if (start < task.ev.startAfter || end > task.ev.endBefore) return [];
    const free = [];
    for (const cId of task.ev.courts) {
      const c = courtById.get(cId);
      if (start < c.open || end > c.close) continue;
      if (grid[slotIdx][c.colIdx] !== null) continue;
      free.push(cId);
    }
    if (task.preferredCourts && task.preferredCourts.length) {
      const pref = new Set(task.preferredCourts);
      free.sort((a, b) => (pref.has(b) ? 1 : 0) - (pref.has(a) ? 1 : 0));
    }
    return free;
  }

  for (let slotIdx = 0; slotIdx < slotTimes.length; slotIdx++) {
    while (true) {
      const candidates = tasks.filter(t => {
        if (t.nextRoundIdx >= t.rounds.length) return false;
        if (slotIdx <= t.lastCompletedRoundSlot) return false;
        const free = availableCourtsForTask(t, slotIdx);
        if (!free.length) return false;
        if (!t.canSplit) {
          if (slotIdx - t.lastCompletedRoundSlot < minGap) return false;
          if (free.length < t.pendingPairs.length) return false;
          const people = t.pendingPairs.flatMap(([a, b]) => [...individualKeys(a), ...individualKeys(b)]);
          return canPlayAtSlot(people, slotIdx);
        }
        return t.pendingPairs.some(([a, b]) => canPlayAtSlot([...individualKeys(a), ...individualKeys(b)], slotIdx));
      });

      if (!candidates.length) break;

      candidates.sort((a, b) => {
        const inProgA = a.pendingPairs.length < a.rounds[a.nextRoundIdx].pairs.length ? 1 : 0;
        const inProgB = b.pendingPairs.length < b.rounds[b.nextRoundIdx].pairs.length ? 1 : 0;
        if (inProgB !== inProgA) return inProgB - inProgA;
        const remA = a.rounds.length - a.nextRoundIdx;
        const remB = b.rounds.length - b.nextRoundIdx;
        if (remB !== remA) return remB - remA;
        if (a.nextRoundIdx !== b.nextRoundIdx) return a.nextRoundIdx - b.nextRoundIdx;
        if (a.evOrder !== b.evOrder) return a.evOrder - b.evOrder;
        return a.groupOrder - b.groupOrder;
      });

      const chosen = candidates[0];
      const roundNo = chosen.nextRoundIdx + 1;
      const freeCourts = availableCourtsForTask(chosen, slotIdx);
      const pairsToPlace = chosen.canSplit
        ? chosen.pendingPairs.filter(([a, b]) => canPlayAtSlot([...individualKeys(a), ...individualKeys(b)], slotIdx)).slice(0, freeCourts.length)
        : chosen.pendingPairs.slice();
      const chosenCourts = freeCourts.slice(0, pairsToPlace.length);
      if (!chosen.preferredCourts && chosenCourts.length === chosen.rounds[chosen.nextRoundIdx].pairs.length) {
        chosen.preferredCourts = chosenCourts.slice();
      }

      const placedKeys = new Set();
      pairsToPlace.forEach(([p1, p2], idx) => {
        placedKeys.add(pairSortKey(p1, p2));
        const courtId = chosenCourts[idx];
        const colIdx = courtById.get(courtId).colIdx;
        grid[slotIdx][colIdx] = {
          eventId: chosen.ev.id,
          division: chosen.ev.short,
          theme: chosen.ev.theme,
          group: chosen.groupName,
          round: roundNo,
          label: `${chosen.ev.short}-${chosen.groupName}组-第${roundNo}轮`,
          player1: p1,
          player2: p2,
          court: courtId,
          startMin: slotTimes[slotIdx],
          endMin: slotTimes[slotIdx] + spec.slotMinutes,
          time: formatClock(slotTimes[slotIdx]),
          endTime: formatClock(slotTimes[slotIdx] + spec.slotMinutes),
        };
        for (const person of [...individualKeys(p1), ...individualKeys(p2)]) {
          if (!playerSlots.has(person)) playerSlots.set(person, []);
          playerSlots.get(person).push(slotIdx);
        }
      });

      chosen.roundMaxSlot = Math.max(chosen.roundMaxSlot, slotIdx);
      chosen.pendingPairs = chosen.pendingPairs.filter(([p1, p2]) => !placedKeys.has(pairSortKey(p1, p2)));
      if (!chosen.pendingPairs.length) {
        chosen.lastCompletedRoundSlot = chosen.roundMaxSlot;
        chosen.nextRoundIdx += 1;
        chosen.roundMaxSlot = -Infinity;
        chosen.pendingPairs = chosen.nextRoundIdx < chosen.rounds.length
          ? chosen.rounds[chosen.nextRoundIdx].pairs.slice()
          : [];
      }
    }
  }

  const unfinished = tasks.filter(t => t.nextRoundIdx < t.rounds.length);
  if (unfinished.length) {
    const summary = unfinished
      .map(t => `${t.ev.short}-${t.groupName}组 (已完成 ${t.nextRoundIdx}/${t.rounds.length} 轮)`)
      .join(', ');
    throw new Error(`场地或开放时段不足以排完所有比赛（需满足至少 ${spec.restSlots} 个时段休息）：${summary}`);
  }

  let firstUsed = 0;
  while (firstUsed < grid.length && grid[firstUsed].every(cell => cell === null)) firstUsed++;
  let lastUsed = grid.length - 1;
  while (lastUsed >= firstUsed && grid[lastUsed].every(cell => cell === null)) lastUsed--;

  const activeSlots = slotTimes.slice(firstUsed, lastUsed + 1);
  const activeGrid = grid.slice(firstUsed, lastUsed + 1);

  const rows = activeSlots.map((startMin, idx) => ({
    time: formatClock(startMin),
    startMin,
    endMin: startMin + spec.slotMinutes,
    matches: activeGrid[idx].map(m => (m ? {
      label: m.label,
      player1: m.player1,
      player2: m.player2,
      eventId: m.eventId,
      group: m.group,
      theme: m.theme,
    } : null)),
  }));

  return {
    spec,
    courts: spec.courts.map(c => c.id),
    rows,
    activeGrid,
    activeSlots,
  };
}

function populateDerivativeSheets(workbook, courts, rows, slotMinutes, metaNotes) {
  const existingMatchList = workbook.getWorksheet('Match List');
  if (existingMatchList) workbook.removeWorksheet(existingMatchList.id);
  const existingGroups = workbook.getWorksheet('Group Assignments');
  if (existingGroups) workbook.removeWorksheet(existingGroups.id);
  const existingNotes = workbook.getWorksheet('Notes');
  if (existingNotes) workbook.removeWorksheet(existingNotes.id);

  const matchSheet = workbook.addWorksheet('Match List');
  matchSheet.addRow(MATCH_LIST_HEADERS);
  matchSheet.getRow(1).font = { bold: true };

  const groupStats = new Map();
  let totalMatches = 0;

  let runningMin = null;
  const stepMinutes = slotMinutes || 30;

  rows.forEach(row => {
    if (row.time) runningMin = parseClock(row.time);
    else if (runningMin != null) runningMin += stepMinutes;
    const startText = row.time ? formatClock(runningMin) : (runningMin != null ? formatClock(runningMin) : '');
    const endText = runningMin != null ? formatClock(runningMin + stepMinutes) : '';
    row.matches.forEach((m, cIdx) => {
      if (!m) return;
      totalMatches += 1;
      const courtId = courts[cIdx];
      const parsed = /^([^-]+)-([A-Z]+)组-第(\d+)轮$/.exec(m.label);
      const division = parsed ? parsed[1] : m.label.split('-')[0];
      const group = m.group || (parsed ? parsed[2] : '');
      const round = parsed ? Number(parsed[3]) : 1;
      matchSheet.addRow([startText, endText, courtId, division, group, round, m.player1, m.player2]);

      const gKey = `${division}|${group}`;
      if (!groupStats.has(gKey)) {
        groupStats.set(gKey, {
          division,
          group,
          players: new Set(),
          rounds: new Set(),
          matches: 0,
          courts: new Set(),
          firstTime: startText,
          lastTime: endText || startText,
        });
      }
      const stat = groupStats.get(gKey);
      stat.players.add(m.player1);
      stat.players.add(m.player2);
      stat.rounds.add(round);
      stat.matches += 1;
      stat.courts.add(courtId);
      if (!stat.firstTime && startText) stat.firstTime = startText;
      if (endText || startText) stat.lastTime = endText || startText;
    });
  });

  matchSheet.columns.forEach((col, idx) => {
    col.width = idx >= 6 ? 28 : 14;
  });

  const groupSheet = workbook.addWorksheet('Group Assignments');
  groupSheet.addRow(GROUP_SHEET_HEADERS);
  groupSheet.getRow(1).font = { bold: true };
  for (const stat of groupStats.values()) {
    const courtList = [...stat.courts].sort((a, b) => a - b).map(c => `Court ${c}`).join(', ');
    const span = stat.firstTime && stat.lastTime ? `${stat.firstTime}–${stat.lastTime}` : stat.firstTime;
    groupSheet.addRow([
      stat.division,
      stat.group,
      stat.players.size,
      stat.rounds.size,
      stat.matches,
      courtList,
      span,
    ]);
  }
  groupSheet.columns.forEach(col => { col.width = 18; });

  const notesSheet = workbook.addWorksheet('Notes');
  notesSheet.addRow(['项目说明', '内容']);
  notesSheet.getRow(1).font = { bold: true };
  const notes = metaNotes || [
    ['总场次', `${totalMatches} 场小组循环赛`],
    ['使用球场', courts.map(c => `Court ${c}`).join(', ')],
    ['维护约定', '如在 Excel 中手动调整 All Courts，导入时请使用 --sheet all-courts --sync-workbook 同步其余工作表与 JSON。'],
  ];
  notes.forEach(pair => notesSheet.addRow(pair));
  notesSheet.getColumn(1).width = 22;
  notesSheet.getColumn(2).width = 76;
}

function buildDraftWorkbook(draft) {
  const workbook = new ExcelJS.Workbook();
  const allCourts = workbook.addWorksheet('All Courts');
  allCourts.addRow(['Timestamp', ...draft.spec.courts.map(c => `Court ${c.id}`)]);
  allCourts.getRow(1).font = { bold: true };
  allCourts.views = [{ state: 'frozen', xSplit: 1, ySplit: 1 }];

  draft.activeSlots.forEach((startMin, rIdx) => {
    const endMin = startMin + draft.spec.slotMinutes;
    const rowValues = [formatClock(startMin)];
    draft.spec.courts.forEach((court, cIdx) => {
      const m = draft.activeGrid[rIdx][cIdx];
      if (m) {
        rowValues.push(`${m.label}\n${m.player1} vs ${m.player2}`);
      } else if (startMin < court.open) {
        rowValues.push(`${formatClock(court.open)} 起可用`);
      } else if (endMin > court.close) {
        rowValues.push('场地已关闭');
      } else {
        rowValues.push(null);
      }
    });
    const excelRow = allCourts.addRow(rowValues);
    excelRow.getCell(1).font = { bold: true };
    excelRow.getCell(1).alignment = { vertical: 'top' };
    draft.spec.courts.forEach((_, cIdx) => {
      const cell = excelRow.getCell(cIdx + 2);
      cell.alignment = { wrapText: true, vertical: 'top' };
      const m = draft.activeGrid[rIdx][cIdx];
      if (m && THEME_FILLS[m.theme]) {
        cell.fill = {
          type: 'pattern',
          pattern: 'solid',
          fgColor: { argb: THEME_FILLS[m.theme] },
        };
      }
    });
  });

  allCourts.getColumn(1).width = 14;
  for (let i = 2; i <= draft.spec.courts.length + 1; i++) {
    allCourts.getColumn(i).width = 28;
  }

  const totalMatches = draft.rows.reduce((sum, r) => sum + r.matches.filter(Boolean).length, 0);
  populateDerivativeSheets(workbook, draft.courts, draft.rows, draft.spec.slotMinutes, [
    ['赛程标题', draft.spec.title],
    ['仅含小组循环赛', `共 ${totalMatches} 场，覆盖 ${draft.courts.length} 片球场`],
    ['单场时段与休息', `每时段 ${draft.spec.slotMinutes} 分钟；同一球员相邻场次至少间隔 ${draft.spec.restSlots} 个时段`],
    ['人工调整同步提示', '在 All Courts 手动调场后，运行 generate_schedule.js --mode import --sheet all-courts --sync-workbook 自动同步派生表与网站快照。'],
  ]);

  return workbook;
}

function readAllCourtsSheet(sheet) {
  if (!sheet) throw new Error('Workbook must contain the All Courts sheet.');
  if (cellText(sheet.getCell(1, 1)) !== 'Timestamp') {
    throw new Error('Expected "Timestamp" in All Courts cell A1.');
  }
  const colEntries = [];
  const seen = new Set();
  for (let col = 2; col <= sheet.columnCount; col++) {
    const header = cellText(sheet.getCell(1, col));
    if (!header) continue;
    const m = /^Court\s+(\d+)$/i.exec(header);
    if (!m) throw new Error(`Invalid court header at column ${col}: ${header}`);
    const court = Number(m[1]);
    if (court < 1 || seen.has(court)) throw new Error(`Invalid or duplicate court header: ${header}`);
    seen.add(court);
    colEntries.push({ court, col });
  }
  if (!colEntries.length) throw new Error('All Courts sheet has no Court columns.');
  colEntries.sort((a, b) => a.court - b.court);
  const courts = colEntries.map(e => e.court);

  const rows = [];
  for (let r = 2; r <= sheet.rowCount; r++) {
    const row = sheet.getRow(r);
    const time = cellText(row.getCell(1));
    const matches = colEntries.map(({ col }) => {
      const text = cellText(row.getCell(col));
      if (!text || AVAILABILITY_NOTE_RE.test(text)) return null;
      const lines = text.split('\n').map(s => s.trim()).filter(Boolean);
      const players = lines.slice(1).join(' ').split(/\s+vs\s+/);
      if (lines.length < 2 || players.length !== 2 || !players[0].trim() || !players[1].trim()) {
        throw new Error(`Expected "<label>\\n<player1> vs <player2>" at ${row.getCell(col).address}.`);
      }
      return {
        label: lines[0],
        player1: players[0].trim(),
        player2: players[1].trim(),
      };
    });
    if (matches.some(Boolean)) rows.push({ time, matches });
  }
  if (!rows.length) throw new Error('All Courts sheet contains no scheduled matches.');
  return { courts, rows };
}

function hasStandardMatchList(sheet) {
  return Boolean(sheet) && MATCH_LIST_HEADERS.every((h, idx) => cellText(sheet.getCell(1, idx + 1)) === h);
}

function readStandardMatchList(sheet) {
  if (!hasStandardMatchList(sheet)) {
    throw new Error('Match List sheet is missing or does not match expected Chinese headers.');
  }
  const courtsSet = new Set();
  const rowsByTime = new Map();
  for (let r = 2; r <= sheet.rowCount; r++) {
    const row = sheet.getRow(r);
    const vals = [];
    for (let c = 1; c <= MATCH_LIST_HEADERS.length; c++) vals.push(cellText(row.getCell(c)));
    if (vals.every(v => v === null)) continue;

    const [time, , courtRaw, division, group, roundRaw, player1, player2] = vals;
    const court = normalizeCourtNumber(courtRaw);
    const round = Number(roundRaw);
    if (!time || !division || !/^[A-Z]+$/.test(group || '') || !Number.isInteger(round) || round < 1 || !player1 || !player2) {
      throw new Error(`Invalid Match List entry at row ${r}.`);
    }
    if (!rowsByTime.has(time)) rowsByTime.set(time, new Map());
    const slotMap = rowsByTime.get(time);
    if (slotMap.has(court)) throw new Error(`Duplicate court ${court} at ${time} in Match List row ${r}.`);
    slotMap.set(court, {
      label: `${division}-${group}组-第${round}轮`,
      player1,
      player2,
    });
    courtsSet.add(court);
  }
  if (!rowsByTime.size) throw new Error('Match List sheet has no matches.');
  const courts = [...courtsSet].sort((a, b) => a - b);
  const rows = [...rowsByTime.entries()].map(([time, slotMap]) => ({
    time,
    matches: courts.map(c => slotMap.get(c) || null),
  }));
  return { courts, rows };
}

function normalizeMatchLabel(rawLabel, divisionMap) {
  let label = String(rawLabel || '').trim();
  label = label.replace(/-([A-Z]+)-R(\d+)$/, '-$1组-第$2轮');
  const m = /^([^-]+)-([A-Z]+)组-第(\d+)轮$/.exec(label);
  if (!m) {
    throw new Error(`Match label must follow "<项目简称>-<组>组-第<轮>轮" (got "${rawLabel}").`);
  }
  const [, rawDiv, group, roundStr] = m;
  const mapping = divisionMap.get(rawDiv);
  if (!mapping) {
    throw new Error(`Unknown division prefix "${rawDiv}" in "${rawLabel}". Provide it in --spec or --events.`);
  }
  const canonicalDiv = mapping.short || rawDiv;
  return {
    label: `${canonicalDiv}-${group}组-第${Number(roundStr)}轮`,
    eventId: mapping.eventId,
    group,
    round: Number(roundStr),
    theme: mapping.theme || '',
  };
}

function attachEventMetadata(rawSchedule, divisionMap) {
  const rows = rawSchedule.rows.map(row => ({
    time: row.time,
    matches: row.matches.map(match => {
      if (!match) return null;
      const meta = normalizeMatchLabel(match.label, divisionMap);
      const entry = {
        label: meta.label,
        player1: match.player1,
        player2: match.player2,
        eventId: meta.eventId,
        group: meta.group,
      };
      if (meta.theme) entry.theme = meta.theme;
      return entry;
    }),
  })).filter(row => row.matches.some(Boolean));
  return { courts: rawSchedule.courts, rows };
}

function matchSignatureSet(schedule, slotMinutes = 30) {
  const out = new Set();
  let runningMin = null;
  schedule.rows.forEach((row, rIdx) => {
    if (row.time) runningMin = parseClock(row.time);
    else if (runningMin != null) runningMin += slotMinutes;
    const timeKey = runningMin != null ? formatClock(runningMin) : `row#${rIdx + 1}`;
    row.matches.forEach((m, cIdx) => {
      if (!m) return;
      const court = schedule.courts[cIdx];
      out.add(`${timeKey}|C${court}|${m.label}|${pairSortKey(m.player1, m.player2)}`);
    });
  });
  return out;
}

function diffSignatures(setA, setB) {
  const onlyA = [...setA].filter(x => !setB.has(x));
  const onlyB = [...setB].filter(x => !setA.has(x));
  return { onlyA, onlyB };
}

function validateScheduleAgainstEvents(schedule, options = {}) {
  const repoRoot = options.repoRoot || process.cwd();
  const eventsDir = options.eventsDir || path.join(repoRoot, '_data', 'events');
  const checkAllEventGroups = options.checkAllEventGroups !== false;
  const slotMinutes = options.slotMinutes == null ? 30 : Number(options.slotMinutes);
  const minRestMinutes = options.minRestMinutes == null ? slotMinutes * 2 : Number(options.minRestMinutes);

  if (!schedule || !Array.isArray(schedule.courts) || !schedule.courts.length) {
    throw new Error('Schedule has no courts.');
  }
  if (!Array.isArray(schedule.rows) || !schedule.rows.length) {
    throw new Error('Schedule has no rows.');
  }

  const eventConfigs = new Map();
  const byEventGroup = new Map();
  const playerTimes = new Map();
  const warnings = [];
  let runningTime = null;

  schedule.rows.forEach((row, rowIdx) => {
    if (row.time) {
      const parsed = parseClock(row.time);
      runningTime = runningTime != null ? Math.max(parsed, runningTime + slotMinutes) : parsed;
      if (rowIdx === 0) runningTime = parsed;
    } else if (runningTime != null) {
      runningTime += slotMinutes;
    }
    const effectiveTime = runningTime != null ? runningTime : rowIdx * slotMinutes;
    const slotText = row.time ? row.time.replace(/\s+/g, ' ') : formatClock(effectiveTime);
    const slotPeople = new Set();

    row.matches.forEach((match, colIdx) => {
      if (!match) return;
      const court = schedule.courts[colIdx];
      if (court == null) throw new Error(`Row ${rowIdx + 1} has a match with no court column.`);
      if (!match.eventId || !match.group) {
        throw new Error(`Match "${match.label}" at Court ${court} is missing eventId or group.`);
      }
      if (!eventConfigs.has(match.eventId)) {
        const cfgPath = path.join(eventsDir, match.eventId + '.yml');
        if (!fs.existsSync(cfgPath)) throw new Error(`Event config not found: ${cfgPath}`);
        eventConfigs.set(match.eventId, yaml.load(fs.readFileSync(cfgPath, 'utf8')));
      }
      const cfg = eventConfigs.get(match.eventId);
      const players = cfg && cfg.groups ? cfg.groups[match.group] : null;
      if (!Array.isArray(players)) {
        throw new Error(`Group "${match.group}" does not exist in ${match.eventId}.yml.`);
      }
      if (!players.includes(match.player1)) {
        throw new Error(`Player "${match.player1}" not found in ${match.eventId} group ${match.group}.`);
      }
      if (!players.includes(match.player2)) {
        throw new Error(`Player "${match.player2}" not found in ${match.eventId} group ${match.group}.`);
      }
      if (match.player1 === match.player2) {
        throw new Error(`Match in ${match.eventId} group ${match.group} pairs "${match.player1}" against itself.`);
      }

      for (const person of [...individualKeys(match.player1), ...individualKeys(match.player2)]) {
        if (slotPeople.has(person)) {
          throw new Error(`Player conflict at ${slotText}: "${person}" is scheduled on two courts simultaneously.`);
        }
        slotPeople.add(person);
        if (!playerTimes.has(person)) playerTimes.set(person, []);
        playerTimes.get(person).push({ time: effectiveTime, text: slotText, court });
      }

      const gKey = `${match.eventId}|${match.group}`;
      if (!byEventGroup.has(gKey)) byEventGroup.set(gKey, []);
      byEventGroup.get(gKey).push({
        ...match,
        court,
        orderKey: effectiveTime,
      });
    });
  });

  if (checkAllEventGroups) {
    for (const [eventId, cfg] of eventConfigs.entries()) {
      for (const group of Object.keys(cfg.groups || {})) {
        if (!byEventGroup.has(`${eventId}|${group}`)) {
          throw new Error(`Schedule is missing group ${group} of event ${eventId}.`);
        }
      }
    }
  }

  let totalMatches = 0;
  for (const [gKey, matches] of byEventGroup.entries()) {
    totalMatches += matches.length;
    const [eventId, group] = gKey.split('|');
    const players = eventConfigs.get(eventId).groups[group];
    const expectedRounds = roundRobin(players);
    const expectedCount = expectedRounds.reduce((sum, rd) => sum + rd.pairs.length, 0);
    if (matches.length !== expectedCount) {
      throw new Error(`${eventId} group ${group} has ${matches.length} scheduled matches, expected ${expectedCount}.`);
    }

    const byRound = new Map();
    for (const m of matches) {
      const rm = /第(\d+)轮$/.exec(m.label || '');
      if (!rm) {
        throw new Error(`Match label "${m.label}" in ${eventId} group ${group} must end with "第<k>轮".`);
      }
      const rNo = Number(rm[1]);
      if (rNo < 1 || rNo > expectedRounds.length) {
        throw new Error(`Invalid round number in "${m.label}" for ${eventId} group ${group} (expected 1..${expectedRounds.length}).`);
      }
      if (!byRound.has(rNo)) byRound.set(rNo, []);
      byRound.get(rNo).push(m);
    }

    let prevMaxSlot = -Infinity;
    for (let idx = 0; idx < expectedRounds.length; idx++) {
      const rNo = idx + 1;
      const roundMatches = byRound.get(rNo) || [];
      const actualPairs = roundMatches.map(m => pairSortKey(m.player1, m.player2)).sort();
      const expectedPairs = expectedRounds[idx].pairs.map(([a, b]) => pairSortKey(a, b)).sort();
      if (actualPairs.length !== expectedPairs.length || actualPairs.some((v, i) => v !== expectedPairs[i])) {
        throw new Error(`${eventId} group ${group} round ${rNo} pairings do not match roundRobin() order.`);
      }
      const minSlot = Math.min(...roundMatches.map(m => m.orderKey));
      const maxSlot = Math.max(...roundMatches.map(m => m.orderKey));
      if (minSlot <= prevMaxSlot) {
        throw new Error(`${eventId} group ${group} round ${rNo} starts before or at the same slot as round ${rNo - 1}.`);
      }
      prevMaxSlot = maxSlot;
    }
  }

  if (minRestMinutes > 0) {
    for (const [person, entries] of playerTimes.entries()) {
      entries.sort((a, b) => a.time - b.time);
      for (let i = 1; i < entries.length; i++) {
        if (entries[i].time - entries[i - 1].time < minRestMinutes) {
          warnings.push(`${person} adjacent matches at ${entries[i - 1].text} and ${entries[i].text} (< ${minRestMinutes}m apart)`);
        }
      }
    }
  }

  return {
    eventIds: [...eventConfigs.keys()],
    groupCount: byEventGroup.size,
    totalMatches,
    courts: schedule.courts,
    warnings,
  };
}

function parseEventsFlag(eventsArg) {
  const map = new Map();
  if (!eventsArg) return map;
  for (const part of String(eventsArg).split(',').map(s => s.trim()).filter(Boolean)) {
    const eq = part.indexOf('=');
    if (eq <= 0) throw new Error(`Invalid --events entry "${part}". Expected "<简称>=<eventId>[:<theme>]".`);
    const short = part.slice(0, eq).trim();
    const rhs = part.slice(eq + 1).trim();
    const [eventId, theme = ''] = rhs.split(':').map(s => s.trim());
    validateIdSlug(eventId, 'Event id');
    if (theme && !VALID_THEMES.has(theme)) throw new Error(`Invalid theme "${theme}" in --events.`);
    map.set(short, { short, eventId, theme });
  }
  return map;
}

function buildDivisionMap(specObj, eventsArg) {
  const map = parseEventsFlag(eventsArg);
  if (specObj && Array.isArray(specObj.events)) {
    for (const ev of specObj.events) {
      const short = String(ev.short || ev.id).trim();
      map.set(short, { short, eventId: String(ev.id).trim(), theme: ev.theme ? String(ev.theme).trim() : '' });
      if (Array.isArray(ev.aliases)) {
        for (const alias of ev.aliases) {
          map.set(String(alias).trim(), { short, eventId: String(ev.id).trim(), theme: ev.theme ? String(ev.theme).trim() : '' });
        }
      }
    }
  }
  return map;
}

async function importScheduleWorkbook(xlsxPath, options = {}) {
  const repoRoot = options.repoRoot || process.cwd();
  const sheetMode = options.sheet || 'auto';
  const divisionMap = options.divisionMap;
  if (!divisionMap || !divisionMap.size) {
    throw new Error('Division-to-event mapping is required (pass --spec or --events).');
  }

  let bytes = await fsp.readFile(xlsxPath);
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(bytes);

  const allCourtsSheet = workbook.getWorksheet('All Courts');
  const matchListSheet = workbook.getWorksheet('Match List');
  const hasMatchList = hasStandardMatchList(matchListSheet);

  let chosenSheetName = '';
  let rawSchedule = null;

  if (sheetMode === 'all-courts') {
    rawSchedule = attachEventMetadata(readAllCourtsSheet(allCourtsSheet), divisionMap);
    chosenSheetName = 'All Courts';
  } else if (sheetMode === 'match-list') {
    rawSchedule = attachEventMetadata(readStandardMatchList(matchListSheet), divisionMap);
    chosenSheetName = 'Match List';
  } else if (sheetMode === 'auto') {
    if (allCourtsSheet && hasMatchList) {
      const fromAll = attachEventMetadata(readAllCourtsSheet(allCourtsSheet), divisionMap);
      const fromList = attachEventMetadata(readStandardMatchList(matchListSheet), divisionMap);
      const diff = diffSignatures(matchSignatureSet(fromAll), matchSignatureSet(fromList));
      if (diff.onlyA.length || diff.onlyB.length) {
        throw new Error(
          `Workbook "All Courts" and "Match List" are out of sync ` +
          `(${diff.onlyA.length} only in All Courts, ${diff.onlyB.length} only in Match List). ` +
          `Re-run with --sheet all-courts --sync-workbook (if All Courts was edited) or --sheet match-list.`
        );
      }
      rawSchedule = fromAll;
      chosenSheetName = 'All Courts';
    } else if (hasMatchList) {
      rawSchedule = attachEventMetadata(readStandardMatchList(matchListSheet), divisionMap);
      chosenSheetName = 'Match List';
    } else {
      rawSchedule = attachEventMetadata(readAllCourtsSheet(allCourtsSheet), divisionMap);
      chosenSheetName = 'All Courts';
    }
  } else {
    throw new Error(`Invalid --sheet mode "${sheetMode}". Expected auto, all-courts, or match-list.`);
  }

  const report = validateScheduleAgainstEvents(rawSchedule, {
    repoRoot,
    eventsDir: options.eventsDir,
    minRestMinutes: options.minRestMinutes,
  });
  if (report.warnings.length && !options.allowBackToBack) {
    throw new Error(
      `Back-to-back player rest violation(s) detected: ${report.warnings.slice(0, 3).join('; ')}. ` +
      `Adjust the schedule or pass --allow-back-to-back if intentional.`
    );
  }

  if (options.syncWorkbook && chosenSheetName === 'All Courts') {
    populateDerivativeSheets(workbook, rawSchedule.courts, rawSchedule.rows, options.slotMinutes || 30);
    const outBuf = await workbook.xlsx.writeBuffer();
    bytes = Buffer.from(outBuf);
    await fsp.writeFile(xlsxPath, bytes);
  }

  const data = {
    source: {
      file: path.basename(xlsxPath),
      sheet: chosenSheetName,
      sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
    },
    courts: rawSchedule.courts,
    rows: rawSchedule.rows,
  };

  if (options.outputJsonPath) {
    if (fs.existsSync(options.outputJsonPath) && !options.force) {
      throw new Error(`Refusing to overwrite existing schedule JSON: ${options.outputJsonPath} (pass --force to update).`);
    }
    await fsp.mkdir(path.dirname(options.outputJsonPath), { recursive: true });
    await fsp.writeFile(options.outputJsonPath, JSON.stringify(data, null, 2) + '\n', 'utf8');
  }

  if (options.bindEvents && options.scheduleId) {
    const eventsDir = options.eventsDir || path.join(repoRoot, '_data', 'events');
    for (const eventId of report.eventIds) {
      upsertTopLevelYamlScalar(path.join(eventsDir, eventId + '.yml'), 'schedule', options.scheduleId);
    }
  }

  return { data, report };
}

function renderSchedulePageMarkdown(opts) {
  validateIdSlug(opts.scheduleId, 'Schedule id');
  const lines = [
    '---',
    'layout: page',
    `title: ${JSON.stringify(opts.title || '比赛赛程')}`,
    `description: ${JSON.stringify(opts.description || opts.title || '比赛赛程')}`,
  ];
  if (opts.permalink) lines.push(`permalink: ${opts.permalink}`);
  lines.push('wide: true', '---', '');
  const attrs = [`id=${JSON.stringify(opts.scheduleId)}`];
  if (opts.backUrl) attrs.push(`back_url=${JSON.stringify(opts.backUrl)}`);
  if (opts.backLabel) attrs.push(`back_label=${JSON.stringify(opts.backLabel)}`);
  lines.push(`{% include schedule.html ${attrs.join(' ')} %}`, '');
  return lines.join('\n');
}

async function runCli(argv = process.argv.slice(2), repoRoot = process.cwd()) {
  const { values } = parseArgs({
    args: argv,
    options: {
      mode: { type: 'string', default: '' },
      spec: { type: 'string' },
      xlsx: { type: 'string' },
      id: { type: 'string' },
      output: { type: 'string' },
      events: { type: 'string' },
      sheet: { type: 'string', default: 'auto' },
      'sync-workbook': { type: 'boolean', default: false },
      'bind-events': { type: 'boolean', default: false },
      'allow-back-to-back': { type: 'boolean', default: false },
      page: { type: 'string' },
      title: { type: 'string' },
      description: { type: 'string' },
      permalink: { type: 'string' },
      'back-url': { type: 'string' },
      'back-label': { type: 'string' },
      force: { type: 'boolean', default: false },
    },
    strict: true,
  });

  const specObj = values.spec ? loadStructuredFile(path.resolve(repoRoot, values.spec)) : null;
  const scheduleId = values.id || (specObj && specObj.id) || '';
  const mode = values.mode || (specObj && values.xlsx && !scheduleId && !values.output ? 'draft' : '');
  if (!['draft', 'import', 'full', 'verify'].includes(mode)) {
    throw new Error('Specify --mode draft | import | full | verify.');
  }

  if (mode === 'draft' || mode === 'full') {
    if (!specObj) throw new Error(`--spec is required for --mode ${mode}.`);
    if (!values.xlsx) throw new Error(`--xlsx is required for --mode ${mode}.`);
    const xlsxPath = path.resolve(repoRoot, values.xlsx);
    if (fs.existsSync(xlsxPath) && !values.force) {
      throw new Error(`Refusing to overwrite existing workbook: ${xlsxPath} (pass --force to overwrite).`);
    }
    const draft = generateScheduleDraft(specObj, { repoRoot });
    const workbook = buildDraftWorkbook(draft);
    await fsp.mkdir(path.dirname(xlsxPath), { recursive: true });
    await workbook.xlsx.writeFile(xlsxPath);
    console.log(`Generated draft workbook: ${xlsxPath} (${draft.rows.length} slots, ${draft.courts.length} courts)`);
    if (mode === 'draft') return { mode, xlsxPath, draft };
  }

  if (mode === 'import' || mode === 'full') {
    if (!values.xlsx) throw new Error(`--xlsx is required for --mode ${mode}.`);
    if (scheduleId) validateIdSlug(scheduleId, 'Schedule id');
    const outputJsonPath = values.output
      ? path.resolve(repoRoot, values.output)
      : scheduleId
        ? path.join(repoRoot, '_data', 'schedules', scheduleId + '.json')
        : '';
    if (!outputJsonPath) throw new Error('Provide --id <schedule-id> or --output <path.json> for import.');
    const inferredId = scheduleId || path.basename(outputJsonPath, '.json');
    const divisionMap = buildDivisionMap(specObj, values.events);
    const slotMinutes = specObj && specObj.slot_minutes ? Number(specObj.slot_minutes) : 30;
    const minRestMinutes = specObj && specObj.rest_slots != null
      ? (Number(specObj.rest_slots) + 1) * slotMinutes
      : slotMinutes * 2;

    const result = await importScheduleWorkbook(path.resolve(repoRoot, values.xlsx), {
      repoRoot,
      sheet: values.sheet,
      divisionMap,
      outputJsonPath,
      scheduleId: inferredId,
      syncWorkbook: values['sync-workbook'],
      bindEvents: values['bind-events'],
      allowBackToBack: values['allow-back-to-back'],
      slotMinutes,
      minRestMinutes,
      force: values.force,
    });

    if (values.page) {
      const pagePath = path.resolve(repoRoot, values.page);
      if (fs.existsSync(pagePath) && !values.force) {
        throw new Error(`Refusing to overwrite existing page: ${pagePath} (pass --force to overwrite).`);
      }
      const md = renderSchedulePageMarkdown({
        scheduleId: inferredId,
        title: values.title || (specObj && specObj.title) || '比赛赛程',
        description: values.description || values.title || (specObj && specObj.title) || '比赛赛程',
        permalink: values.permalink || '',
        backUrl: values['back-url'] || (specObj && specObj.back_url) || '',
        backLabel: values['back-label'] || (specObj && specObj.back_label) || '',
      });
      await fsp.mkdir(path.dirname(pagePath), { recursive: true });
      await fsp.writeFile(pagePath, md, 'utf8');
      console.log(`Generated schedule page: ${pagePath}`);
    }

    console.log(
      `Imported ${result.report.totalMatches} matches (${result.report.groupCount} groups, ${result.data.courts.length} courts) -> ${outputJsonPath}`
    );
    return result;
  }

  if (mode === 'verify') {
    const jsonPath = values.output
      ? path.resolve(repoRoot, values.output)
      : scheduleId
        ? path.join(repoRoot, '_data', 'schedules', scheduleId + '.json')
        : '';
    if (!jsonPath || !fs.existsSync(jsonPath)) {
      throw new Error('Provide an existing schedule via --id <schedule-id> or --output <path.json>.');
    }
    const schedule = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    const report = validateScheduleAgainstEvents(schedule, {
      repoRoot,
      minRestMinutes: values['allow-back-to-back'] ? 0 : 60,
    });
    if (report.warnings.length && !values['allow-back-to-back']) {
      throw new Error(`Rest interval warnings: ${report.warnings.join('; ')}`);
    }
    console.log(
      `Verified ${jsonPath}: ${report.totalMatches} matches across ${report.groupCount} groups and ${report.courts.length} courts.`
    );
    return { schedule, report };
  }
}

module.exports = {
  roundRobin,
  parseClock,
  formatClock,
  normalizeCourtNumber,
  individualKeys,
  upsertTopLevelYamlScalar,
  normalizeSpec,
  generateScheduleDraft,
  buildDraftWorkbook,
  readAllCourtsSheet,
  readStandardMatchList,
  hasStandardMatchList,
  attachEventMetadata,
  validateScheduleAgainstEvents,
  buildDivisionMap,
  importScheduleWorkbook,
  renderSchedulePageMarkdown,
  runCli,
};

if (require.main === module) {
  runCli().catch(err => {
    console.error(err.message || err);
    process.exitCode = 1;
  });
}
