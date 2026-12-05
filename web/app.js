"use strict";
const $ = id => document.getElementById(id);
const subjects = ["", "文字・語彙", "文法", "讀解", "聽解"];
const officialMinutes = {
  N1: {listening: 55},
  N2: {listening: 50},
  N3: {vocabulary: 30, grammarReading: 70, listening: 40},
  N4: {vocabulary: 25, grammarReading: 55, listening: 35},
  N5: {vocabulary: 20, grammarReading: 40, listening: 30}
};
const writtenNames = {written: "筆試", vocabulary: "文字・語彙", grammarReading: "文法・讀解"};
const isBreak = stage => stage === "grammarBreak" || stage === "break";
const afterPhase = stage => stage === "vocabulary" ? "grammarBreak" : writtenNames[stage] ? "break" : "done";
const prefix = "jlpt-mock-exam.v1.";
const fontKey = "jlpt-mock-exam.ui.font";
const modeKey = "jlpt-mock-exam.ui.mode";
const themeKey = "jlpt-mock-exam.ui.theme";
const countdownKey = "jlpt-mock-exam.ui.showCountdown";
const showCountdown = $("showCountdown");
const listeningGraceMs = 5000;
const UNKNOWN_CHOICE = "unknown";
const modeLabel = mode => mode === "practice" ? "練習模式" : "模擬考";
const statusLabels = {correct: "答對", wrong: "答錯", unknown: "不會", blank: "未答"};
const exportPaperCache = new Map();

let papers = [], exam, session, review = false, activeTrack = "", ticket = 0;
let releasePaper = null;
let selectedMode = "exam";
let activeTiming = {indices: [], startedAt: null};
let selectedLevel = null;
let statusFilter = "all";
let reviewFilter = "all";
let playbackRate = 1;
let practicePlayback = null;
let playbackFailed = false;
let isOpening = false;
let lastPassageKey = null;
let lastPassageScroll = 0;

const part = id => id.includes("_vietnam");
const levelOf = id => id.split("_")[1];
const label = id => id.slice(0, 7).replace("-", " / ") + (part(id) ? " · 越南卷" : "");
const media = path => "/media/" + exam.id + "/" + path.split("/").map(encodeURIComponent).join("/");

function element(tag, text, cls) {
  const el = document.createElement(tag);
  if (text != null) el.textContent = text;
  if (cls) el.className = cls;
  return el;
}
function button(text, action, cls) {
  const el = element("button", text, cls);
  el.type = "button";
  el.onclick = action;
  return el;
}
function japanese(markup, cls = "") {
  const box = element("div", null, "jp" + (cls ? " " + cls : ""));
  box.lang = "ja";
  const template = document.createElement("template");
  template.innerHTML = markup || "";
  const allowed = new Set("P U BR SPAN DIV B CENTER TABLE TBODY THEAD TR TH TD".split(" "));
  for (const node of Array.from(template.content.querySelectorAll("*"))) {
    if (!allowed.has(node.tagName)) node.replaceWith(...node.childNodes);
    else for (const attr of Array.from(node.attributes)) node.removeAttribute(attr.name);
  }
  box.append(template.content);
  return box;
}

/* ---------- 字體大小偏好 ---------- */
function applyFont(size) {
  const valid = ["sm", "md", "lg"].includes(size) ? size : "md";
  if (valid === "md") document.documentElement.removeAttribute("data-font");
  else document.documentElement.setAttribute("data-font", valid);
  for (const btn of document.querySelectorAll(".fontBtn")) {
    const active = btn.dataset.font === valid;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-pressed", String(active));
  }
  try { localStorage.setItem(fontKey, valid); } catch {}
}

function applyTheme(value) {
  const theme = value === "paper" ? "paper" : "light";
  document.documentElement.dataset.theme = theme;
  for (const btn of document.querySelectorAll(".themeControl button"))
    btn.setAttribute("aria-pressed", String(btn.dataset.theme === theme));
}

function askConfirmation(title, message, action, {cancel = "取消", destructive = false} = {}) {
  const dialog = $("confirmation");
  if (dialog.onclose) return Promise.resolve(false);
  $("confirmTitle").textContent = title;
  $("confirmMessage").textContent = message;
  $("cancelAction").textContent = cancel;
  $("confirmAction").textContent = action;
  $("confirmAction").classList.toggle("destructive", destructive);
  return new Promise(resolve => {
    dialog.onclose = () => {
      const confirmed = dialog.returnValue === "confirm";
      dialog.returnValue = "";
      dialog.onclose = null;
      resolve(confirmed);
    };
    dialog.showModal();
  });
}

function cancelConfirmation() {
  const dialog = $("confirmation");
  dialog.returnValue = "";
  if (dialog.open) dialog.close("cancel");
}

/* ---------- 圖片放大檢視 ---------- */
function openLightbox(src, alt) {
  const dlg = $("lightbox");
  const img = $("lightboxImg");
  img.src = src;
  img.alt = alt || "放大後的題目附圖";
  if (typeof dlg.showModal === "function") dlg.showModal();
  else dlg.setAttribute("open", "");
}
function closeLightbox() {
  const dlg = $("lightbox");
  if (dlg.open) {
    if (typeof dlg.close === "function") dlg.close();
    else dlg.removeAttribute("open");
  }
}

/* ---------- 本地進度儲存 ---------- */
function loadSaved(id) {
  try { return JSON.parse(localStorage.getItem(prefix + id)); }
  catch { return null; }
}
function answerStatus(chosen, answer) {
  if (chosen == null) return "blank";
  if (chosen === UNKNOWN_CHOICE) return "unknown";
  return chosen === answer ? "correct" : "wrong";
}
const seconds = ms => ms == null ? null : Math.round(ms / 100) / 10;
function questionResult(record, item, index) {
  return {status: answerStatus(record.answers?.[index], item.answer),
    timeMs: record.timingEnabled ? record.questionTimes?.[index] ?? null : null};
}
function summarizeQuestions(questions) {
  const total = questions.length;
  const counts = {correct: 0, wrong: 0, unknown: 0, blank: 0};
  let measured = 0, ms = 0;
  for (const q of questions) {
    counts[q.status]++;
    if (q.timeMs != null) {
      ms += q.timeMs;
      measured++;
    }
  }
  return {total, answered: total - counts.blank, ...counts,
    accuracyPct: total ? Math.round(counts.correct / total * 100) : 0,
    totalTimeMs: measured ? ms : null, avgTimeMs: measured ? ms / measured : null};
}
function computeResult(paper = exam, record = session) {
  if (!paper || !record) return null;
  const rows = paper.items.map((item, i) => questionResult(record, item, i));
  const {accuracyPct, ...stats} = summarizeQuestions(rows);
  return {...stats, accuracy: accuracyPct};
}
function isQuestionTimingActive() {
  return Boolean(exam && session && releasePaper && !$("desk").hidden && !review &&
    (writtenNames[session.stage] || session.stage === "listening" || session.stage === "practice") &&
    document.visibilityState !== "hidden");
}
function currentTimedIndices() {
  return isQuestionTimingActive() ? [session.index] : [];
}
function syncQuestionTimer(now = Date.now()) {
  const indices = currentTimedIndices();
  activeTiming = {indices, startedAt: indices.length ? now : null};
}
function flushQuestionTime(now = Date.now()) {
  const {indices, startedAt} = activeTiming;
  if (session && startedAt != null && indices.length) {
    const end = typeof session.deadline === "number" ? Math.min(now, session.deadline) : now;
    const share = Math.round(Math.max(0, end - startedAt) / indices.length);
    if (share) {
      session.questionTimes ||= {};
      session.timingEnabled = true;
      for (const i of indices) session.questionTimes[i] = (session.questionTimes[i] || 0) + share;
    }
  }
  activeTiming = {indices: [], startedAt: null};
}
function formatDuration(ms) {
  if (ms == null) return "未記錄";
  const sec = Math.round(ms / 1000);
  if (ms > 0 && sec === 0) return "< 1 秒";
  if (sec < 60) return sec + " 秒";
  if (sec < 3600) return Math.floor(sec / 60) + " 分 " + String(sec % 60).padStart(2, "0") + " 秒";
  return Math.floor(sec / 3600) + " 時 " + String(Math.floor(sec % 3600 / 60)).padStart(2, "0") + " 分";
}
function save() {
  if (!releasePaper || !exam || !session) return;
  const now = Date.now();
  flushQuestionTime(now);
  syncQuestionTimer(now);
  // Keep the saved pre-listening checkpoint until the whole attempt is submitted.
  if (session.stage === "listening") return;
  session.total = exam.items.length;
  if (session.stage !== "done") session.updatedAt = now;
  if (session.stage === "done") session.result = computeResult();
  try { localStorage.setItem(prefix + exam.id, JSON.stringify(session)); }
  catch { $("notice").textContent = "瀏覽器無法儲存進度，請保持此頁開啟。"; }
}
async function json(url) {
  const res = await fetch(url);
  if (!res.ok) throw Error("無法載入題庫，請確認本機服務正在執行。");
  return res.json();
}

/* ---------- 題庫正規化與雜湊驗證 ---------- */
function normalize(id, raw) {
  const items = [];
  const paperCode = id.slice(0, 7).replace("-", "") + levelOf(id);
  const splitVocabulary = Boolean(officialMinutes[levelOf(id)].vocabulary);
  const writtenCounts = {written: 0, grammarReading: 0};
  const clips = new Set();
  let listeningGroup = 0;
  for (const [section, group] of raw.sections.entries()) {
    const subject = Math.floor(group.questionType / 10);
    const writtenPart = splitVocabulary && subject > 1 ? "grammarReading" : "written";
    if (subject === 4) listeningGroup++;
    // Variant papers can lack shared passages. Keep standalone language items
    // and listening items with printed, pictured or explicitly spoken options.
    if (part(id) && !(subject === 1 || [21, 22].includes(group.questionType) || subject === 4)) continue;
    function visit(q, parents, path) {
      if (!q) return;
      if (q.questions) {
        q.questions.forEach((child, i) => visit(child, [...parents, q], [...path, i]));
        return;
      }
      let paperRef;
      if (subject === 4) {
        // The top-level listening prompt can contain multiple answer rows.
        paperRef = {group: listeningGroup, number: path[1] + 1};
        if (parents.at(-1)?.questions.length > 1) paperRef.subNumber = path.at(-1) + 1;
      } else {
        // Reused questions can list the printed number for more than one paper.
        const identity = Array.isArray(q.identity) ? q.identity.find(v => v.startsWith(paperCode)) : q.identity;
        const printed = identity?.match(/\*(\d+)$/);
        writtenCounts[writtenPart]++;
        paperRef = {number: printed ? Number(printed[1]) : writtenCounts[writtenPart]};
      }
      const chain = [...parents, q];
      let options = q.options || [];
      if (!options.length && subject === 4) {
        if (group.questionType === 41 && !chain.some(v => v.image)) return;
        const match = group.title.normalize("NFKC").match(/1\s*から\s*([34])/);
        if (!match) return;
        options = Array.from({length: Number(match[1])}, (_, i) => String(i + 1));
      }
      if (!options.length) return;
      const item = {section, subject, group, parents, q, path, paperRef, options, answer: Number(q.answer),
        audio: chain.find(v => v.audio)?.audio, subtitle: chain.find(v => v.subtitle)?.subtitle};
      items.push(item);
      if (subject === 4 && item.audio) clips.add(item.audio);
    }
    group.questions.forEach((q, i) => visit(q, [], [section, i]));
  }
  const firstListening = items.findIndex(q => q.subject === 4);
  const listen = firstListening < 0 ? items.length : firstListening;
  const firstGrammarReading = items.findIndex(q => q.subject === 2 || q.subject === 3);
  return {id, items, base: raw.base, listeningTracks: raw.base.audio ? [raw.base.audio] : [...clips],
    grammar: firstGrammarReading < 0 ? listen : firstGrammarReading, listen};
}
async function questionKeys(items) {
  const encoder = new TextEncoder();
  return Promise.all(items.map(async item => {
    const material = [item.group, ...item.parents, item.q].map(node =>
      [node.title, node.reference, node.image, node.audio, node.subtitle]);
    const data = [item.q.identity, item.subject, material, item.options, item.answer];
    const hash = await crypto.subtle.digest("SHA-256", encoder.encode(JSON.stringify(data)));
    return [...new Uint8Array(hash)].map(byte => byte.toString(16).padStart(2, "0")).join("");
  }));
}
function remapEntries(values, oldKeys, indices) {
  const aligned = {};
  for (const [old, value] of Object.entries(values || {})) {
    const index = indices.get(oldKeys[old]);
    if (index !== undefined) aligned[index] = value;
  }
  return aligned;
}
function alignRecord(record, keys, paper) {
  if (!record.questionKeys || (record.questionKeys.length === keys.length &&
    record.questionKeys.every((key, i) => key === keys[i]))) return record;
  const indices = new Map(keys.map((key, i) => [key, i]));
  const aligned = {...record, answers: remapEntries(record.answers, record.questionKeys, indices)};
  if (record.uncertain) aligned.uncertain = remapEntries(record.uncertain, record.questionKeys, indices);
  if (record.questionTimes) aligned.questionTimes = remapEntries(record.questionTimes, record.questionKeys, indices);
  const index = indices.get(record.questionKeys[record.index]);
  if (index === undefined) {
    aligned.index = ["listening", "break"].includes(record.stage) ? paper.listen : 0;
    Object.assign(aligned, {track: null, position: 0, advanceAt: null});
  } else aligned.index = index;
  aligned.questionKeys = keys;
  return aligned;
}
// Older practice records could flag an explicit "unknown" answer as uncertain.
function clearUnknownFlags(record) {
  for (const index of Object.keys(record.uncertain || {})) {
    if (record.answers[index] === UNKNOWN_CHOICE) delete record.uncertain[index];
  }
}
async function restoreRecord(record, keys, paper) {
  clearUnknownFlags(record);
  const name = levelOf(paper.id) + " " + label(paper.id);
  if (!record.questionKeys) {
    if (!await askConfirmation("沿用舊紀錄？", name + " 的舊紀錄只有題號。請確認題目與順序和上次作答相同，再沿用答案。", "沿用答案")) return false;
  } else {
    const aligned = alignRecord(record, keys, paper);
    const lost = Object.keys(record.answers).length - Object.keys(aligned.answers).length;
    const lostFlags = Object.keys(record.uncertain || {}).length - Object.keys(aligned.uncertain || {}).length;
    if ((lost || lostFlags) && !await askConfirmation("沿用其餘紀錄？", name + " 有題目已修改或移除，將略過 " + lost + " 筆答案與 " +
        lostFlags + " 個不確定標記。", "沿用紀錄")) return false;
    Object.assign(record, aligned);
  }
  if (record.mode !== "practice") record.mode = "exam";
  return true;
}

// Resolve with a release function while the browser holds the exclusive lock.
function acquirePaper(id) {
  return new Promise((resolve, reject) => {
    navigator.locks.request(prefix + id, {ifAvailable: true}, lock => {
      if (!lock) { resolve(null); return; }
      return new Promise(release => resolve(release));
    }).catch(reject);
  });
}

function referencePaper(id) {
  const month = paper => Number(paper.slice(0, 4)) * 12 + Number(paper.slice(5, 7));
  const distance = paper => Math.abs(month(paper) - month(id));
  return papers.filter(paper => !part(paper) && levelOf(paper) === levelOf(id))
    .sort((a, b) => distance(a) - distance(b) || a.localeCompare(b))[0];
}
function paperNoteText(id) {
  if (officialMinutes[levelOf(id)].vocabulary) return (part(id) ? "部分試題" : "一般卷") + " · 語彙、文法與讀解、聽解三段計時";
  if (!part(id)) return "一般卷 · 筆試與聽解分段計時";
  const ref = referencePaper(id);
  return ref
    ? "部分試題 · 時限參照 " + levelOf(ref) + " " + label(ref)
    : "部分試題 · 不限時練習";
}
function recordStatus(saved) {
  if (!saved) return "todo";
  return saved.stage === "done" ? "done" : "active";
}

function activeProgress(saved) {
  const answered = Object.keys(saved.answers || {}).length;
  const total = saved.total || saved.result?.total;
  const next = {grammarBreak: " · 待文法・讀解", break: " · 待聽解", listening: " · 待聽解"};
  return "作答中 " + answered + (total ? "/" + total : " 題") + (next[saved.stage] || "");
}

/* ==========================================================================
   首頁渲染：級別分頁、狀態篩選、年份分組試卷卡片、我的作答紀錄
   ========================================================================== */

function setOpeningState(opening) {
  isOpening = opening;
  for (const btn of document.querySelectorAll(".paperTile, .recordOpenBtn")) {
    btn.disabled = opening;
  }
}

function renderLevelTabs() {
  const container = $("levels");
  const levels = [...new Set(papers.map(levelOf))].sort();
  if (!selectedLevel || !levels.includes(selectedLevel)) {
    selectedLevel = levels.includes("N3") ? "N3" : levels[0];
  }
  container.replaceChildren();
  for (const level of levels) {
    const count = papers.filter(id => levelOf(id) === level).length;
    const option = element("label", null, "levelTab");
    const radio = element("input");
    radio.type = "radio";
    radio.name = "level";
    radio.id = "level-" + level;
    radio.value = level;
    radio.checked = level === selectedLevel;

    const box = element("span", null, "levelTabBox");
    box.append(level, element("span", String(count), "levelTabCount"));
    option.append(radio, box);
    container.append(option);
  }
}

function renderSummaryPills() {
  const levels = [...new Set(papers.map(levelOf))];
  $("catalogCount").textContent = levels.length + " 級別 · " + papers.length + " 份試卷";
  let done = 0, active = 0;
  for (const id of papers) {
    const saved = loadSaved(id);
    if (!saved) continue;
    if (saved.stage === "done") done++;
    else active++;
  }
  const summary = $("progressSummary");
  if (done || active) {
    const parts = [];
    if (done) parts.push("已完成 " + done);
    if (active) parts.push("作答中 " + active);
    summary.textContent = parts.join(" · ");
    summary.hidden = false;
  } else {
    summary.hidden = true;
  }
}

function renderPaperCards() {
  const list = $("paperList");
  list.replaceChildren();

  const levelIds = papers.filter(id => levelOf(id) === selectedLevel);
  const counts = { all: levelIds.length, todo: 0, active: 0, done: 0 };
  for (const id of levelIds) counts[recordStatus(loadSaved(id))]++;

  const filterNames = { all: "全部", todo: "未作答", active: "作答中", done: "已交卷" };
  for (const btn of $("statusFilters").querySelectorAll(".filterBtn")) {
    const key = btn.dataset.filter;
    btn.classList.toggle("active", key === statusFilter);
    btn.setAttribute("aria-pressed", String(key === statusFilter));
    btn.textContent = filterNames[key] + (counts[key] ? " " + counts[key] : "");
  }

  const visible = levelIds.filter(id => statusFilter === "all" || recordStatus(loadSaved(id)) === statusFilter);
  if (!visible.length) {
    list.append(element("p", "目前沒有符合條件的試卷。", "empty"));
    return;
  }

  for (const id of visible) {
    const saved = loadSaved(id);
    const status = recordStatus(saved);

    const tile = element(
      "button",
      null,
      "paperTile" + (status === "active" ? " isActive" : status === "done" ? " isDone" : "")
    );
    tile.type = "button";
    tile.id = "paper-" + id;
    tile.dataset.paperId = id;
    tile.disabled = isOpening;
    tile.title = levelOf(id) + " " + label(id) + " — " + paperNoteText(id);
    tile.onclick = () => openPaper(id, false, saved ? saved.mode : selectedMode);

    const row1 = element("div", null, "tileRow1");
    row1.append(element("span", id.slice(0, 7).replace("-", " / "), "tileDate"));
    const badges = element("span", null, "tileBadges");
    if (part(id)) badges.append(element("span", "越南", "tileVariant"));
    if (saved?.mode === "practice") badges.append(element("span", "練習", "tileMode"));
    if (badges.childElementCount) row1.append(badges);

    const row2 = element("div", null, "tileRow2");
    const statusEl = element("span", null, "tileStatus" + (status !== "todo" ? " " + status : ""));
    const dot = element("span", null, "statusDot" + (status !== "todo" ? " " + status : ""));

    let statusText;
    if (status === "done") {
      statusText = saved?.result
        ? saved.result.accuracy + "%（" + saved.result.correct + "/" + saved.result.total + "）"
        : "已交卷 · " + Object.keys(saved.answers || {}).length + " 題";
    } else if (status === "active") {
      statusText = activeProgress(saved);
    } else {
      statusText = part(id) ? "部分試題" : "未作答";
    }
    statusEl.append(dot, statusText);
    row2.append(statusEl, element("span", "→", "tileArrow"));

    tile.append(row1, row2);
    list.append(tile);
  }
}

function renderHistory() {
  const history = $("previous");
  history.replaceChildren();
  const records = papers
    .map(id => [id, loadSaved(id)])
    .filter(([, s]) => s)
    .sort((a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0) || b[0].localeCompare(a[0]));

  $("recordCount").textContent = String(records.length);
  const doneIds = records.filter(([, saved]) => saved.stage === "done").map(([id]) => id);
  $("exportAllBar").hidden = !doneIds.length;
  $("exportAllLabel").textContent = "跨卷彙整匯出（共 " + doneIds.length + " 卷已完成）";
  $("exportAllActions").replaceChildren();
  if (doneIds.length) addExportButtons($("exportAllActions"), "複製彙整 AI 文字", "下載彙整 JSON",
    () => historyExport(doneIds, true));
  if (!records.length) {
    history.append(element("p", "尚無作答紀錄。\n點選試卷即可開始。", "empty"));
    return;
  }

  for (const [id, saved] of records) {
    const done = saved.stage === "done";

    const row = element("div", null, "historyItem");
    const seal = element("span", levelOf(id), "gradeTag " + (done ? "done" : "active"));
    const main = element("div", null, "recordMain");

    const info = element("div", null, "recordInfo");
    let detail;
    if (done) {
      detail = saved.result
        ? "已交卷 · " + saved.result.accuracy + "%（" + saved.result.correct + "/" + saved.result.total + "）"
        : "已交卷 · 已答 " + Object.keys(saved.answers || {}).length + " 題";
    } else {
      detail = activeProgress(saved);
    }
    if (saved.mode === "practice") detail = "練習 · " + detail;
    info.append(element("strong", label(id)), element("small", detail));

    const actions = element("div", null, "recordActions");
    const openBtn = button(done ? "成績" : "繼續", () => openPaper(id), "recordOpenBtn" + (done ? "" : " primary"));
    openBtn.id = "resume-" + id;
    openBtn.disabled = isOpening;
    actions.append(openBtn);
    if (!saved.questionKeys) {
      const restart = button("重作", () => {
        restartPaper(id, selectedMode);
      }, "link");
      restart.id = "restart-" + id;
      actions.append(restart);
    }
    if (done) addExportButtons(actions, "複製 AI 文字", "下載 JSON", () => historyExport([id], false));
    const remove = button("刪除", () => deleteRecord(id), "link linkDanger");
    remove.id = "delete-" + id;
    actions.append(remove);

    main.append(info, actions);
    row.append(seal, main);
    history.append(row);
  }
}

function home(selected) {
  ticket++;
  window.removeEventListener("beforeunload", confirmListeningUnload);
  cancelConfirmation();
  closeLightbox();
  if (exam && session && activeTrack) savePosition();
  if (exam && session && session.stage !== "done") save();
  activeTiming = {indices: [], startedAt: null};
  setTrack(null);
  exam = session = null;
  lastPassageKey = null;
  lastPassageScroll = 0;
  if (releasePaper) releasePaper();
  releasePaper = null;
  $("notice").textContent = "";
  review = false;
  $("reviewBar").hidden = true;
  $("deskGrid").classList.remove("hasSplit");
  $("question").classList.remove("splitMode");
  $("desk").hidden = true;
  $("home").hidden = false;
  setOpeningState(false);
  if (selected) selectedLevel = levelOf(selected);
  renderSummaryPills();
  renderLevelTabs();
  renderPaperCards();
  renderHistory();
}

async function deleteRecord(id) {
  let release;
  try {
    release = await acquirePaper(id);
    if ($("home").hidden) return;
    if (!release) {
      $("notice").textContent = "這份試卷正在其他分頁使用，請先返回選卷或關閉該分頁。";
      return;
    }
    const name = levelOf(id) + " " + label(id);
    if (!await askConfirmation("刪除作答紀錄？", "「" + name + "」的作答紀錄刪除後無法復原。", "刪除", {destructive: true})) return;
    localStorage.removeItem(prefix + id);
    renderSummaryPills();
    renderLevelTabs();
    renderPaperCards();
    renderHistory();
    $("historyHeading").focus({preventScroll: true});
    $("notice").textContent = "已刪除「" + name + "」的作答紀錄。";
  } catch {
    $("notice").textContent = "刪除失敗，請確認瀏覽器允許存取作答紀錄。";
  } finally {
    if (release) release();
  }
}

/* ==========================================================================
   開啟試卷與考試流程控制
   ========================================================================== */

async function restartPaper(id, mode) {
  if (await askConfirmation("重新作答？", "新的「" + modeLabel(mode) + "」作答將取代本卷紀錄。", "重新作答", {destructive: true}))
    await openPaper(id, true, mode);
}
async function openPaper(id, fresh = false, mode = selectedMode) {
  const myTicket = ++ticket;
  let acquired = null;
  setOpeningState(true);
  $("notice").textContent = "正在載入試卷 " + levelOf(id) + " " + label(id) + "…";
  try {
    const raw = await json("/api/paper/" + id);
    const official = officialMinutes[levelOf(id)];
    const ref = !official.vocabulary && part(id) && !raw.base.duration?.languageKnowledgeReading && referencePaper(id);
    if (ref) raw.base.duration = (await json("/api/paper/" + ref)).base.duration;
    const paper = normalize(id, raw);
    if (!paper.items.length) throw Error("這份試卷沒有可作答的題目。");
    paper.minutes = {...official, written: raw.base.duration?.languageKnowledgeReading};
    const keys = await questionKeys(paper.items);
    if (myTicket !== ticket) return;
    if (!releasePaper || exam?.id !== id) {
      acquired = await acquirePaper(id);
      if (myTicket !== ticket) return;
      if (!acquired) {
        $("notice").textContent = "這份試卷已在其他分頁開啟。請先關閉該分頁或返回選卷，再繼續作答。";
        return;
      }
    }
    const record = fresh ? null : loadSaved(id);
    const restored = !record || await restoreRecord(record, keys, paper);
    if (myTicket !== ticket) return;
    if (!restored) {
      $("notice").textContent = "";
      return;
    }
    if (acquired) {
      if (releasePaper) releasePaper();
      releasePaper = acquired;
      acquired = null;
    }
    exam = paper;
    lastPassageKey = null;
    lastPassageScroll = 0;
    session = record || {
      mode: mode === "practice" ? "practice" : "exam", stage: "practice", index: 0, answers: {},
      deadline: null, position: 0, track: null, advanceAt: null,
      questionTimes: Object.fromEntries(paper.items.map((_, i) => [i, 0]))
    };
    if (session.stage !== "done") {
      session.questionTimes ||= {};
      session.timingEnabled = true;
    }
    exportPaperCache.delete(id);
    session.questionKeys = keys;
    if (session.stage === "listening") {
      for (let i = exam.listen; i < exam.items.length; i++) {
        delete session.answers[i];
        if (session.uncertain) delete session.uncertain[i];
        session.questionTimes[i] = 0;
      }
      setStage("break");
    }
    let stage = session.stage;
    if (stage === "practice" && (official.vocabulary || paper.minutes.written || !paper.listen)) {
      stage = "written";
      if (official.vocabulary) stage = paper.grammar ? "vocabulary" : "grammarReading";
    }
    stage = skipEmptyStages(stage);
    if (stage !== session.stage) setStage(stage, session.index);
    const [lo, hi] = bounds();
    if (session.index < lo || session.index >= hi) session.index = lo;
    review = false;
    $("notice").textContent = "";
    $("home").hidden = true;
    $("desk").hidden = false;
    save();
    render();
    syncQuestionTimer();
    $("examTitle").focus({preventScroll: true});
    window.scrollTo(0, 0);
  } catch (err) {
    $("notice").textContent = String(err);
  } finally {
    if (acquired) acquired();
    if (myTicket === ticket) setOpeningState(false);
  }
}

function bounds() {
  if (session.stage === "vocabulary") return [0, exam.grammar];
  if (session.stage === "grammarReading") return [exam.grammar, exam.listen];
  if (session.stage === "written") return [0, exam.listen];
  if (session.stage === "listening") return [exam.listen, exam.items.length];
  return [0, exam.items.length];
}

function skipEmptyStages(stage) {
  if (stage === "vocabulary" && exam.grammar === 0) stage = "grammarBreak";
  if ((stage === "grammarBreak" || stage === "grammarReading") && exam.grammar === exam.listen) stage = "break";
  if (stage === "written" && exam.listen === 0) stage = "break";
  if ((stage === "break" || stage === "listening") && exam.listen === exam.items.length) stage = "done";
  return stage;
}

function listeningTrackIndex(src = session.track) {
  return exam.listeningTracks.findIndex(path => media(path) === src);
}

function setListeningTrack(index) {
  const title = exam.base.audio ? "整場聽力" : "聽力錄音 " + (index + 1) + " / " + exam.listeningTracks.length;
  setTrack(exam.listeningTracks[index], title);
}

function savePosition() {
  if (!session || review || !activeTrack || session.stage === "listening" || session.stage === "done" || !$("player").readyState) return;
  session.position = $("player").currentTime;
  session.track = activeTrack;
  save();
}

function setTrack(path, title = "") {
  const src = path ? media(path) : "";
  const locked = session?.stage === "listening";
  const player = $("player");
  if (locked) playbackRate = 1;
  if (player.defaultPlaybackRate !== playbackRate) player.defaultPlaybackRate = playbackRate;
  if (player.playbackRate !== playbackRate) player.playbackRate = playbackRate;
  player.controls = !locked;
  player.hidden = locked;
  $("sound").classList.toggle("isListening", locked && Boolean(src));
  $("reviewAudio").hidden = locked || !src;
  $("soundLabel").textContent = title;
  $("advanceStatus").textContent = "";
  if (src === activeTrack) return;
  practicePlayback = null;
  playbackFailed = false;
  activeTrack = src;
  player.pause();
  player.removeAttribute("src");
  $("sound").hidden = !src;
  player.onloadedmetadata = null;
  if (src) {
    const pos = !review && session.track === src ? session.position : 0;
    player.onloadedmetadata = () => { if (pos > 0 && pos < player.duration) player.currentTime = pos; };
    player.src = src;
  }
  player.load();
}

function playClip() {
  const src = activeTrack;
  if (!src || session?.stage !== "listening" || session.advanceAt) return;
  const record = session, player = $("player");
  playbackFailed = false;
  if (player.error) {
    const position = player.currentTime;
    player.load();
    player.currentTime = position;
  }
  player.play().catch(err => {
    if (session !== record || session.stage !== "listening" || src !== activeTrack) return;
    if (err.name !== "AbortError") playbackFailed = true;
    updatePlayback();
  });
  updatePlayback();
}

function updatePlayback() {
  const listening = session?.stage === "listening", player = $("player");
  const retry = playbackFailed || Boolean(player.error);
  const button = $("playPause");
  button.disabled = Boolean(session?.advanceAt);
  button.hidden = !listening || (session.mode !== "practice" && (button.disabled || (!player.paused && !retry)));
  button.textContent = retry ? "重試播放" : player.paused ? "▶ 播放" : "❚❚ 暫停";
  const playing = listening && !retry && !player.paused && !player.ended && player.readyState >= player.HAVE_FUTURE_DATA;
  $("sound").classList.toggle("isPlaying", playing);
  let status = "";
  if (listening) {
    if (session.advanceAt || player.ended) status = "已播畢";
    else if (retry) status = "播放失敗";
    else if (playing) status = "播放中";
    else if (!player.paused || !player.readyState) status = "讀取音訊中…";
    else status = player.currentTime ? "已暫停" : "準備播放";
  }
  if ($("soundStatus").textContent !== status) $("soundStatus").textContent = status;
  updateSoundTime();
}

function updateSoundTime() {
  const seconds = Math.floor($("player").currentTime || 0);
  const value = session?.stage === "listening"
    ? String(Math.floor(seconds / 60)).padStart(2, "0") + ":" + String(seconds % 60).padStart(2, "0") : "";
  if ($("soundTime").textContent !== value) $("soundTime").textContent = value;
}

function updateListeningCountdown() {
  if (session?.stage !== "listening" || !session.advanceAt) return;
  const seconds = Math.ceil((session.advanceAt - Date.now()) / 1000);
  if (seconds > 0) {
    const message = (showCountdown.checked ? seconds + " 秒後" : "即將") + "交卷";
    if ($("advanceStatus").textContent !== message) $("advanceStatus").textContent = message;
    return;
  }
  session.advanceAt = null;
  transition("done");
}

function setStage(stage, index) {
  session.stage = stage;
  if (stage === "listening") window.addEventListener("beforeunload", confirmListeningUnload);
  else window.removeEventListener("beforeunload", confirmListeningUnload);
  if (stage === "done") session.updatedAt = Date.now();
  const minutes = exam.minutes[stage];
  session.deadline = minutes ? Date.now() + minutes * 60000 : null;
  session.index = index ?? bounds()[0];
  session.track = null;
  session.position = 0;
  session.advanceAt = null;
}

function transition(stage) {
  cancelConfirmation();
  flushQuestionTime();
  setStage(skipEmptyStages(stage));
  lastPassageKey = null;
  lastPassageScroll = 0;
  save();
  render();
  syncQuestionTimer();
  window.scrollTo(0, 0);
}

function accountForPracticeBuffering() {
  if (!practicePlayback) return;
  const playedMs = ($("player").currentTime - practicePlayback.position) * 1000;
  const remainingMs = practicePlayback.remainingMs - playedMs;
  session.deadline = Math.max(session.deadline, Date.now() + remainingMs);
}

function expire() {
  if (!session?.deadline) return false;
  accountForPracticeBuffering();
  if (session.stage === "listening" && session.mode !== "practice" && !session.advanceAt) {
    const player = $("player");
    const index = listeningTrackIndex(activeTrack);
    if (index >= 0 && !player.paused) {
      const remaining = exam.listeningRemainingMs[index] - player.currentTime * 1000;
      session.deadline = Math.max(session.deadline, Date.now() + remaining + listeningGraceMs);
    }
  }
  if (Date.now() < session.deadline) return false;
  flushQuestionTime(session.deadline);
  transition(afterPhase(session.stage));
  return true;
}

function tick() {
  if (!session || expire()) return;
  showTime();
  updateListeningCountdown();
}

function showTime() {
  const clock = $("clock");
  if (!session.deadline || session.advanceAt || !showCountdown.checked) {
    clock.textContent = "";
    clock.classList.remove("warn", "urgent");
    return;
  }
  const sec = Math.max(0, Math.ceil((session.deadline - Date.now()) / 1000));
  clock.textContent = "剩餘 " + Math.floor(sec / 60) + ":" + String(sec % 60).padStart(2, "0");
  clock.classList.toggle("urgent", sec <= 300);
  clock.classList.toggle("warn", sec > 300 && sec <= 600);
}

async function finishPhase() {
  if (expire()) return;
  const [lo, hi] = bounds();
  const blank = exam.items.slice(lo, hi).filter((_, i) => session.answers[i + lo] == null).length;
  const unknown = exam.items.slice(lo, hi).filter((_, i) => session.answers[i + lo] === UNKNOWN_CHOICE).length;
  const uncertain = exam.items.slice(lo, hi).filter((_, i) => session.uncertain?.[i + lo]).length;
  const counts = (blank ? "這一階段還有 " + blank + " 題未答。\n" : "") +
    (unknown ? "另有 " + unknown + " 題標記為「不會」。\n" : "") +
    (uncertain ? "另有 " + uncertain + " 題標記為「不確定」。\n" : "");
  const stage = session.stage, record = session;
  const name = writtenNames[stage];
  const timing = stage === "listening" ? "確認期間，錄音與倒數會繼續。" : session.deadline ? "確認期間，計時仍會繼續。" : "";
  const ok = await askConfirmation(name ? "結束" + name + "？" : "確定交卷並查看成績？",
    counts + (name ? "交卷後將鎖定本階段答案。\n" : "") + timing,
    name ? "結束本階段" : "確認交卷", {cancel: "繼續作答"});
  if (ok && session === record && session.stage === stage && !expire()) transition(afterPhase(stage));
}

function capturePassageScroll() {
  const pane = $("question").querySelector(".passagePane");
  if (pane) lastPassageScroll = pane.scrollTop;
}

function jump(i) {
  if (expire()) return;
  capturePassageScroll();
  flushQuestionTime();
  session.index = i;
  save();
  render();
  syncQuestionTimer();
  $("question").querySelector("h2")?.focus({preventScroll: true});
  window.scrollTo(0, 0);
  const resp = $("question").querySelector(".responsePane");
  if (resp) resp.scrollTop = 0;
}

/* ==========================================================================
   題目渲染：單欄模式 & 長文讀解左右並排模式
   ========================================================================== */

function picture(path) {
  const wrap = element("div", null, "figureWrap");
  const img = element("img", null, "figure");
  const src = media(path);
  img.alt = "題目附圖（點擊可放大檢視）";
  img.src = src;
  img.tabIndex = 0;
  img.setAttribute("role", "button");
  img.onclick = () => openLightbox(src, "題目附圖");
  img.onkeydown = e => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      openLightbox(src, "題目附圖");
    }
  };
  wrap.append(img, element("span", "點擊圖片可放大檢視", "figureHint"));
  return wrap;
}

function hasReadingPassage(item) {
  if (item.subject === 4) return false;
  return Boolean(item.group.reference || item.parents.some(p => p.title || p.image));
}

function passageIdentity(item) {
  return JSON.stringify([
    item.section,
    item.group.reference || "",
    item.parents.map(p => [p.title || "", p.image || ""])
  ]);
}

function updateAnsweredCount() {
  const [lo, hi] = bounds();
  const total = hi - lo;
  const answered = exam.items.slice(lo, hi).filter((_, i) => session.answers[lo + i] != null).length;
  $("count").textContent = "已答 " + answered + " / " + total;
  const pct = total ? Math.round(answered / total * 100) : 0;
  $("progressFill").style.inlineSize = (session.stage === "done" && !review ? 100 : pct) + "%";
}

function parseExplanation(text) {
  const clues = [], options = [], notes = [];
  let section = clues, option = null;
  let continuation = [];
  for (const raw of text.split(/\r?\n/)) {
    let line = raw.trim();
    if (!line) continue;
    line = line.replace(/^#{1,4}\s+/, "").replace(/\*\*([^*]+)\*\*/g, "$1");
    const heading = line.match(/^【?(解題線索|逐項比較|選項比較|補充說明[／/]易混詞|補充說明|易混詞)】?(?:\s*[：:]\s*|$)/);
    if (heading) {
      if (option) option.lines.push(...continuation);
      continuation = [];
      section = heading[1] === "解題線索" ? clues : /比較$/.test(heading[1]) ? options : notes;
      option = null;
      line = line.slice(heading[0].length).trim();
      if (!line) continue;
    }
    const numbered = line.match(/^(?:[-*•]\s*)?(?:選項\s*)?[(（]?([1-4１-４])(?:\s*[.．、:：)）]\s*|\s+(?!\d)|(?=[「『]))(.+)$/u);
    if (numbered && section !== notes) {
      if (option) option.lines.push(...continuation);
      continuation = [];
      option = {number: Number(numbered[1].normalize("NFKC")), lines: [numbered[2]]};
      options.push(option);
      section = options;
    } else if (option) {
      if (/^\s/.test(raw) && !continuation.length) option.lines.push(line);
      else continuation.push(line);
    } else {
      if (section === options) section = options.length ? notes : clues;
      section.push(line);
    }
  }
  notes.push(...continuation);
  return {clues, options, notes};
}

function appendExplanationText(node, text) {
  const japaneseRuns = /「[^「」\n]*[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}][^「」\n]*」|『[^『』\n]*[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}][^『』\n]*』|[\p{Script=Han}ぁ-ヿ々]+[（(][ぁ-ヿー]+[）)]|[～〜][\p{Script=Han}ぁ-ヿ々ー]+|[ぁ-ヿー]+/gu;
  let offset = 0;
  for (const match of text.matchAll(japaneseRuns)) {
    const span = element("span", match[0], "jpInline");
    span.lang = "ja";
    node.append(text.slice(offset, match.index), span);
    offset = match.index + match[0].length;
  }
  node.append(text.slice(offset));
}

function renderExplanation(output, text, answer, chosen) {
  const {clues, options, notes} = parseExplanation(text);
  output.replaceChildren();
  function paragraphs(title, lines) {
    if (!lines.length) return;
    output.append(element("h3", title));
    for (const line of lines) {
      const p = element("p");
      appendExplanationText(p, line);
      output.append(p);
    }
  }
  paragraphs("解題線索", clues);
  if (options.length) {
    const list = element("ol", null, "optionComparison");
    list.setAttribute("role", "list");
    for (const {number, lines} of options) {
      const row = element("li");
      row.value = number;
      const badge = element("b", String(number), "optionNumber");
      row.append(badge);
      if (number === answer + 1 || (Number.isInteger(chosen) && number === chosen + 1)) {
        const correct = number === answer + 1;
        row.className = correct ? "correct" : "wrong";
        row.append(element("strong", correct ? "正解" : "你的答案", "optionState"));
      }
      const body = element("span");
      appendExplanationText(body, lines.join("\n"));
      row.append(body);
      list.append(row);
    }
    output.append(element("h3", "逐項比較"), list);
  }
  paragraphs("補充說明／易混詞", notes);
}

async function readExplanationStream(response, onEvent) {
  const reader = response.body.getReader(), decoder = new TextDecoder();
  let buffer = "";
  try {
    while (true) {
      const {done, value} = await reader.read();
      if (done) throw Error("解析串流提前結束，請重試。");
      buffer += decoder.decode(value, {stream: true});
      let boundary;
      while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
        const frame = buffer.slice(0, boundary.index);
        buffer = buffer.slice(boundary.index + boundary[0].length);
        const data = frame.split(/\r?\n/).filter(line => line.startsWith("data:"))
          .map(line => line.slice(5).trimStart()).join("\n");
        if (!data) continue;
        const event = JSON.parse(data);
        if (event.error) throw Error(event.error);
        if (event.done && event.explanation) return event.explanation;
        onEvent(event);
      }
    }
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
}

function explanationPanel(item, chosen) {
  const panel = element("div", null, "explanation");
  const head = element("div", null, "explanationHeader");
  head.append(element("span", "AI 解析", "explanationTitle"));

  if (item.subject === 4 && !item.subtitle) {
    panel.append(head, element("p", "本題沒有逐字稿，需聽取音檔才能解釋。", "mutedText"));
    return panel;
  }
  const request = {paper: exam.id, path: item.path, chosen: chosen ?? null};
  const trigger = button("解釋這題", () => load(true));
  const output = element("div", "", "explanationBody");
  const status = element("span", "", "mutedText");
  status.setAttribute("role", "status");
  head.append(trigger, status);
  panel.append(head, output);

  async function load(generate) {
    trigger.disabled = true;
    const thinking = "AI 正在思考解題線索…";
    status.textContent = generate ? thinking : "";
    output.replaceChildren();
    try {
      const res = await fetch("/api/explanation", {
        method: "POST",
        headers: {"Content-Type": "application/json"},
        body: JSON.stringify({...request, generate, stream: generate})
      });
      const type = res.headers.get("Content-Type") || "";
      let text;
      if (res.ok && type.includes("text/event-stream")) {
        const preview = document.createTextNode("");
        output.append(preview);
        text = await readExplanationStream(res, event => {
          if (event.status === "thinking") status.textContent = thinking;
          if (event.delta) {
            if (!preview.length) status.textContent = "正在撰寫解析…";
            preview.appendData(event.delta);
          }
        });
      } else if (type.includes("application/json")) {
        const data = await res.json();
        if (!res.ok) throw Error(data.error || "載入解析失敗。");
        text = data.explanation;
      } else throw Error("無法載入解析服務，請重新啟動本機伺服器。");
      if (text) {
        renderExplanation(output, text, item.answer, chosen);
        trigger.remove();
        status.textContent = generate ? "解析完成" : "";
      }
    } catch (err) {
      output.replaceChildren();
      status.textContent = err.message;
      trigger.textContent = "重試解析";
    } finally {
      trigger.disabled = false;
    }
  }
  load(false);
  return panel;
}

function paperNumber(ref) {
  return ref.subNumber ? ref.number + "(" + ref.subNumber + ")" : String(ref.number);
}
function questionLabel(ref) {
  return ref.group ? "問題 " + ref.group + "・" + paperNumber(ref) + " 番" : "第 " + ref.number + " 題";
}
function buildQuestionHeading(item, index) {
  const head = element("div", null, "questionHead");
  const h2 = element("h2");
  h2.id = "question-" + index;
  h2.tabIndex = -1;
  h2.append(element("span", subjects[item.subject], "subjectBadge"), questionLabel(item.paperRef));
  if (session.stage === "listening" && item.paperRef.subNumber === 1 && item.parents.at(-1)?.questions.length === 2)
    h2.append(element("span", "本題共有兩道小題", "blankPill"));
  if (item.group.questionType === 23) h2.append(element("span", "空格 " + item.paperRef.number, "blankPill"));
  head.append(h2);
  if (!review) {
    const label = element("label", null, "uncertainty");
    const check = element("input");
    check.type = "checkbox";
    check.checked = Boolean(session.uncertain?.[index]);
    check.onchange = () => {
      if (expire()) return;
      session.uncertain ||= {};
      if (check.checked) {
        session.uncertain[index] = true;
        if (session.answers[index] === UNKNOWN_CHOICE) delete session.answers[index];
      } else delete session.uncertain[index];
      saveQuestionResponse(head.parentElement, index);
    };
    label.append(check, "⚑ 不確定");
    head.append(label);
  } else if (review && session.uncertain?.[index]) {
    head.append(element("span", "⚑ 作答時不確定", "uncertainty"));
  }
  if (review && session.stage === "done" && session.timingEnabled)
    head.append(element("span", "耗時 " + formatDuration(session.questionTimes?.[index]), "timePill"));
  return head;
}

function saveQuestionResponse(container, index) {
  save();
  const check = container.querySelector(".uncertainty input");
  if (check) check.checked = Boolean(session.uncertain?.[index]);
  for (const choice of container.querySelectorAll(".choices [data-choice-index]")) {
    const selected = choice.dataset.choiceIndex === String(session.answers[index]);
    choice.classList.toggle("selected", selected);
    choice.setAttribute("aria-pressed", String(selected));
  }
  updateAnswerTile($("tile-" + index), index);
  updateAnsweredCount();
}

function buildChoicesAndReview(container, item, index) {
  const choices = element("div", null, "choices");
  if (item.options.every(option => String(option).length <= 10)) choices.classList.add("short");
  const chosen = session.answers[index];

  function addChoice(i, opt) {
    const unknown = i === UNKNOWN_CHOICE;
    const b = button("", () => {
      if (expire()) return;
      session.answers[index] = i;
      if (unknown && session.uncertain) delete session.uncertain[index];
      saveQuestionResponse(container, index);
    }, unknown ? "choice choiceUnknown" : "choice");
    b.dataset.choiceIndex = String(i);
    b.setAttribute("aria-pressed", String(chosen === i));
    if (chosen === i) b.classList.add("selected");
    const result = review && (i === item.answer ? "正解" : chosen === i ? (unknown ? "你的選擇" : "你的答案") : "");
    if (result) b.classList.add(unknown ? "unknownChosen" : i === item.answer ? "correct" : "wrong");
    b.append(element("b", unknown ? "?" : String(i + 1)));
    if (unknown) b.append(element("span", "不會（不猜題）"));
    else if (String(i + 1) !== String(opt)) b.append(japanese(opt));
    if (result) b.append(element("small", result));
    b.disabled = review;
    choices.append(b);
  }
  item.options.forEach((opt, i) => addChoice(i, opt));
  if (session.mode === "practice" || (review && chosen === UNKNOWN_CHOICE)) addChoice(UNKNOWN_CHOICE);
  container.append(choices);

  if (review) {
    let bannerText, bannerCls;
    if (chosen == null) {
      bannerText = "本題未作答　·　正確答案為選項 " + (item.answer + 1);
      bannerCls = "reviewBanner isBlank";
    } else if (chosen === UNKNOWN_CHOICE) {
      bannerText = "？ 本題選擇「不會」　·　正確答案為選項 " + (item.answer + 1);
      bannerCls = "reviewBanner isUnknown";
    } else if (chosen === item.answer) {
      bannerText = "✓ 答對了　·　你的答案為選項 " + (chosen + 1);
      bannerCls = "reviewBanner isCorrect";
    } else {
      bannerText = "× 答錯了　·　你選了選項 " + (chosen + 1) + "，正確答案為選項 " + (item.answer + 1);
      bannerCls = "reviewBanner isWrong";
    }
    container.append(element("div", bannerText, bannerCls));

    if (item.subtitle) {
      const detail = element("details", null, "transcriptBox");
      detail.append(element("summary", "展開聽力逐字稿"), japanese(item.subtitle));
      container.append(detail);
    }
    container.append(explanationPanel(item, chosen));
  }
}

function answerCard(box, index, showInstruction = true, figures = null) {
  const item = exam.items[index];
  const block = element("div", null, "questionBlock");
  block.append(buildQuestionHeading(item, index));
  if (showInstruction && item.group.title) block.append(japanese(item.group.title, "instruction"));
  if (item.group.reference) block.append(japanese(item.group.reference, "context"));
  for (const parent of item.parents) {
    if (parent.title) block.append(japanese(parent.title, "context"));
    if (parent.image) (figures || block).append(picture(parent.image));
  }
  if (item.q.title) block.append(japanese(item.q.title, "promptStem"));
  if (item.q.image) (figures || block).append(picture(item.q.image));
  buildChoicesAndReview(block, item, index);
  box.append(block);
}

function renderSplitQuestion(box, index) {
  const item = exam.items[index];
  const split = element("div", null, "questionSplit");

  // 左欄：共用文章／讀解資料
  const passagePane = element("section", null, "passagePane");
  passagePane.setAttribute("aria-label", "閱讀文章與資料");
  const pHead = element("div", null, "passageHeader");
  pHead.append(element("span", item.subject === 3 ? "讀解本文・資料" : "共用文章・題目說明", "passageLabel"));
  passagePane.append(pHead);

  if (item.group.title) passagePane.append(japanese(item.group.title, "instruction"));
  const body = element("div", null, "passageBody");
  if (item.group.reference) body.append(japanese(item.group.reference, "context"));
  for (const parent of item.parents) {
    if (parent.title) body.append(japanese(parent.title, "context"));
    if (parent.image) body.append(picture(parent.image));
  }
  passagePane.append(body);

  // 右欄：當前小題與選項
  const responsePane = element("section", null, "responsePane");
  responsePane.setAttribute("aria-label", "題目作答區");
  responsePane.append(buildQuestionHeading(item, index));
  if (item.q.title) responsePane.append(japanese(item.q.title, "promptStem"));
  if (item.q.image) responsePane.append(picture(item.q.image));
  buildChoicesAndReview(responsePane, item, index);
  navigation(responsePane);

  split.append(passagePane, responsePane);
  box.append(split);

  // 同篇文章切換小題時保留左側閱讀捲軸位置
  const key = passageIdentity(item);
  if (key === lastPassageKey) {
    passagePane.scrollTop = lastPassageScroll;
  } else {
    lastPassageKey = key;
    lastPassageScroll = 0;
  }
}

function matchesReview(index, filter) {
  const status = answerStatus(session.answers[index], exam.items[index].answer);
  if (filter === "wrong") return status === "wrong";
  if (filter === "needsReview") return status !== "correct" || Boolean(session.uncertain?.[index]);
  return true;
}

function reviewIndices(filter) {
  return exam.items.flatMap((_, i) => matchesReview(i, filter) ? [i] : []);
}

function selectReview(filter, fromScore = false) {
  const indices = reviewIndices(filter);
  review = true;
  reviewFilter = indices.length ? filter : "all";
  const index = fromScore || !indices.includes(session.index) ? indices[0] ?? 0 : session.index;
  jump(index);
}

function updateReviewBar() {
  const bar = $("reviewBar");
  bar.hidden = !review || session.stage !== "done";
  if (bar.hidden) return;
  const labels = {all: "全部", needsReview: "需複習", wrong: "只看錯題"};
  if (!reviewIndices(reviewFilter).length) reviewFilter = "all";
  for (const btn of bar.querySelectorAll("[data-review]")) {
    const filter = btn.dataset.review;
    const indices = reviewIndices(filter);
    btn.disabled = filter !== "all" && !indices.length;
    btn.textContent = labels[filter] + "（" + indices.length + "）";
    btn.setAttribute("aria-pressed", String(filter === reviewFilter));
    if (filter === reviewFilter)
      $("reviewPosition").textContent = "檢討進度 " + (indices.indexOf(session.index) + 1) + " / " + indices.length;
  }
}

function adjacentQuestion(step) {
  if (review && reviewFilter !== "all") {
    const indices = reviewIndices(reviewFilter);
    return indices[indices.indexOf(session.index) + step];
  }
  const [lo, hi] = bounds();
  const next = session.index + step;
  return next >= lo && next < hi ? next : undefined;
}

function navigation(container) {
  const nav = element("div", null, "actions");
  const previous = adjacentQuestion(-1), next = adjacentQuestion(1);
  const prev = button("← 上一題", () => jump(previous));
  prev.disabled = previous === undefined;
  nav.append(prev);
  if (next !== undefined) {
    nav.append(button("下一題 →", () => jump(next), "primary"));
  }
  if (review) {
    nav.append(button("回成績總覽", () => { review = false; render(); }, "link"));
  } else {
    const name = writtenNames[session.stage];
    nav.append(button(name ? "結束" + name + " →" : "交卷看成績", finishPhase, "link"));
  }
  container.append(nav);
  appendShortcutHint(container);
}

function appendShortcutHint(container) {
  const hint = element("p", null, "shortcutHint");
  hint.append("快捷鍵：");
  if (!review) {
    hint.append(element("kbd", "1"), "–", element("kbd", "4"), " 選答 · ");
    if (session.mode === "practice") hint.append(element("kbd", "0"), " 不會 · ");
    hint.append(element("kbd", "F"), " 不確定");
  }
  if (!review) hint.append(" · ");
  hint.append(element("kbd", "←"), " ", element("kbd", "→"), " 切換題目");
  container.append(hint);
}

/* ==========================================================================
   成績通知書與中場休息畫面
   ========================================================================== */

/* ---------- 已交卷紀錄匯出 ---------- */
function cleanMarkup(markup) {
  if (!markup) return "";
  const template = document.createElement("template");
  template.innerHTML = markup;
  function read(node) {
    if (node.nodeType === Node.TEXT_NODE) return node.data;
    if (node.tagName === "BR") return "\n";
    if (node.tagName === "TR") return Array.from(node.cells, cell => read(cell).trim()).join(" | ") + "\n";
    const inner = Array.from(node.childNodes, read).join("");
    if (node.tagName === "U") return "<u>" + inner + "</u>";
    if (node.tagName === "P" || node.tagName === "DIV") return inner + "\n";
    return inner;
  }
  return read(template.content).replace(/\r\n?/g, "\n").split("\n").map(line => line.trim())
    .join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

function groupByField(rows, field) {
  const groups = new Map();
  for (const row of rows) {
    if (!groups.has(row[field])) groups.set(row[field], []);
    groups.get(row[field]).push(row);
  }
  return groups;
}
function exportSummary(rows) {
  const {avgTimeMs, ...stats} = summarizeQuestions(rows);
  return {...stats, totalTimeSec: seconds(stats.totalTimeMs), avgTimeSec: seconds(avgTimeMs)};
}
function groupSummary(rows) {
  const {answered, totalTimeMs, ...stats} = exportSummary(rows);
  return stats;
}
function exportQuestionMaterial(item) {
  return {
    subject: subjects[item.subject], questionType: item.group.questionType, identity: item.q.identity ?? null,
    instruction: cleanMarkup(item.group.title) || null,
    passage: cleanMarkup([item.group.reference, ...item.parents.map(p => p.title)].filter(Boolean).join("\n\n")) || null,
    prompt: cleanMarkup(item.q.title) || null,
    options: item.options.map((opt, j) => ({index: j + 1, text: cleanMarkup(opt)})),
    correctChoice: item.answer + 1, transcript: cleanMarkup(item.subtitle) || null,
    images: [item.group, ...item.parents, item.q].map(n => n.image).filter(Boolean)
  };
}
function buildPaperExportData(paper, record) {
  if (record?.stage !== "done") throw Error("只能匯出已交卷的作答紀錄。");
  const timingRecorded = Boolean(record.timingEnabled);
  const questions = paper.items.map((item, i) => {
    const ans = record.answers?.[i];
    const {status, timeMs} = questionResult(record, item, i);
    const material = exportQuestionMaterial(item);
    const userChoice = ans == null || ans === UNKNOWN_CHOICE ? ans ?? null : ans + 1;
    return {
      ...material, number: i + 1, paperRef: item.paperRef, path: item.path.map(n => n + 1),
      status, statusLabel: statusLabels[status], userChoice, ...(record.uncertain?.[i] ? {uncertain: true} : {}),
      userChoiceLabel: typeof userChoice === "number" ? String(userChoice) : statusLabels[status],
      userChoiceText: ans === UNKNOWN_CHOICE ? "不會" : material.options[ans]?.text ?? null,
      correctChoiceText: material.options[item.answer]?.text ?? "", timeMs, timeSec: seconds(timeMs)
    };
  });
  const summary = exportSummary(questions);
  summary.bySubject = Array.from(groupByField(questions, "subject"), ([subject, rows]) =>
    ({subjectId: subjects.indexOf(subject), subject, ...groupSummary(rows)}));
  summary.byQuestionType = Array.from(groupByField(questions, "questionType"), ([questionType, rows]) =>
    ({questionType, subject: rows[0].subject, instruction: rows[0].instruction || "", ...groupSummary(rows)}));
  return {paperId: paper.id, level: levelOf(paper.id), title: label(paper.id), isVariant: part(paper.id),
    mode: record.mode === "practice" ? "practice" : "exam", modeLabel: modeLabel(record.mode),
    completedAt: record.updatedAt ? new Date(record.updatedAt).toISOString() : null, timingRecorded, summary, questions};
}
function exportPayload(records, multi) {
  const meta = {schemaVersion: "1.0", exportType: multi ? "multi_paper" : "single_paper",
    exportedAt: new Date().toISOString()};
  if (!multi) return {...meta, paper: records[0]};
  const questions = records.flatMap(p => p.questions);
  const {total, totalTimeMs, ...stats} = exportSummary(questions);
  const byLevel = Array.from(groupByField(records, "level"), ([level, group]) =>
    ({level, paperCount: group.length, ...groupSummary(group.flatMap(p => p.questions))}));
  const bySubject = Array.from(groupByField(questions, "subject"), ([subject, rows]) =>
    ({subjectId: subjects.indexOf(subject), subject, ...groupSummary(rows)}));
  return {...meta, overallSummary: {paperCount: records.length, totalQuestions: total, ...stats, byLevel, bySubject},
    papers: records};
}

async function loadKeyedPaper(id) {
  const paper = normalize(id, await json("/api/paper/" + id));
  return {paper, keys: await questionKeys(paper.items)};
}
async function loadPaperForExport(id) {
  if (!exportPaperCache.has(id)) {
    const pending = loadKeyedPaper(id);
    exportPaperCache.set(id, pending);
    try { return await pending; }
    catch (err) { exportPaperCache.delete(id); throw err; }
  }
  return exportPaperCache.get(id);
}
async function historyExport(ids, multi) {
  const loaded = await Promise.all(ids.map(loadPaperForExport));
  // Re-read after fetching: another tab may have restarted or deleted a paper.
  const records = [];
  for (const {paper, keys} of loaded) {
    const record = loadSaved(paper.id);
    if (record?.stage === "done" && !await restoreRecord(record, keys, paper)) throw Error("已取消匯出。");
    records.push(buildPaperExportData(paper, record));
  }
  return exportPayload(records, multi);
}

// Version 1.0 exports contain the displayed question material, but no local question hashes.
function materialSignature(q) {
  return JSON.stringify([q.subject, q.questionType, q.identity, q.instruction, q.passage, q.prompt,
    q.options.map(opt => [opt.index, opt.text]), q.correctChoice, q.transcript, q.images]);
}

async function importPaperRecord(source) {
  const id = source.paperId;
  const {paper, keys} = await loadKeyedPaper(id);
  const updatedAt = source.completedAt === null ? null : Date.parse(source.completedAt);
  if (!["exam", "practice"].includes(source.mode) || typeof source.timingRecorded !== "boolean" ||
      (source.completedAt !== null && (typeof source.completedAt !== "string" || !Number.isFinite(updatedAt)))) {
    throw Error(id + " 的作答模式、耗時標記或交卷時間無效。");
  }
  if (!Array.isArray(source.questions) || source.questions.length !== paper.items.length) {
    throw Error(id + " 的題數與本機題庫不符，請確認試卷版本。");
  }
  const candidates = new Map();
  for (const [i, item] of paper.items.entries()) {
    const signature = materialSignature(exportQuestionMaterial(item));
    if (!candidates.has(signature)) candidates.set(signature, []);
    candidates.get(signature).push(i);
  }
  const record = {stage: "done", index: 0, mode: source.mode, updatedAt, total: paper.items.length,
    answers: {}, questionKeys: keys, timingEnabled: source.timingRecorded, questionTimes: {}};
  const matched = new Set();
  for (const [row, q] of source.questions.entries()) {
    const where = id + " 匯入檔第 " + (row + 1) + " 筆題目";
    if (!Array.isArray(q?.options) || !q.options.every(opt => opt && typeof opt.text === "string")) {
      throw Error(where + " 的選項格式無效。");
    }
    const indices = candidates.get(materialSignature(q)) || [];
    const index = indices.length === 1 ? indices[0] : indices.find(i =>
      JSON.stringify(paper.items[i].path.map(n => n + 1)) === JSON.stringify(q.path));
    if (index === undefined || matched.has(index)) throw Error(where + " 重複或與本機題庫不符。");
    matched.add(index);
    if (q.uncertain !== undefined && typeof q.uncertain !== "boolean") throw Error(where + " 的不確定標記無效。");
    if (q.uncertain) {
      record.uncertain ||= {};
      record.uncertain[index] = true;
    }
    const choice = q.userChoice;
    if (Number.isInteger(choice) && choice >= 1 && choice <= q.options.length) record.answers[index] = choice - 1;
    else if (choice === UNKNOWN_CHOICE && source.mode === "practice") record.answers[index] = UNKNOWN_CHOICE;
    else if (choice !== null) throw Error(where + " 的作答選項無效。");
    if (q.status !== answerStatus(record.answers[index], paper.items[index].answer)) throw Error(where + " 的作答狀態不符。");
    if (q.timeMs !== null) {
      if (!record.timingEnabled || !Number.isSafeInteger(q.timeMs) || q.timeMs < 0) throw Error(where + " 的耗時無效。");
      record.questionTimes[index] = q.timeMs;
    }
  }
  clearUnknownFlags(record);
  record.result = computeResult(paper, record);
  return JSON.stringify(record);
}

async function importRecords(file) {
  const text = await file.text();
  let data;
  try { data = JSON.parse(text); }
  catch { throw Error("無法讀取 JSON，請選擇從作答紀錄下載的檔案。"); }
  if (data?.schemaVersion !== "1.0") throw Error("不支援此檔案格式，請選擇單卷或彙整作答紀錄 JSON。");
  const sources = data.exportType === "single_paper" ? [data.paper] : data.exportType === "multi_paper" ? data.papers : null;
  if (!Array.isArray(sources) || !sources.length) throw Error("檔案中沒有可還原的試卷。");

  const prepared = new Map();
  for (const source of sources) {
    const id = source?.paperId;
    if (!papers.includes(id)) throw Error("本機題庫找不到試卷 " + (id || "（缺少試卷編號）") + "。");
    if (prepared.has(id)) throw Error("檔案中有重複的試卷 " + id + "。");
    prepared.set(id, await importPaperRecord(source));
  }

  const releases = [], originals = new Map(), written = [];
  try {
    for (const id of prepared.keys()) {
      const release = await acquirePaper(id);
      if (!release) throw Error(id + " 正在作答或使用中，請先返回選卷後再還原。");
      releases.push(release);
      originals.set(id, localStorage.getItem(prefix + id));
    }
    if ($("home").hidden || isOpening) throw Error("請返回選卷頁後再還原。");
    const conflicts = [...originals].filter(([, value]) => value !== null).map(([id]) => id);
    if (conflicts.length && !await askConfirmation("取代現有作答紀錄？", "以下試卷已有本機進度或成績，還原將取代這些紀錄。\n" +
        conflicts.join("、"), "取代並還原", {destructive: true})) return "已取消還原。";
    try {
      for (const [id, value] of prepared) {
        localStorage.setItem(prefix + id, value);
        written.push(id);
      }
    } catch {
      for (const id of written.reverse()) {
        const original = originals.get(id);
        if (original === null) localStorage.removeItem(prefix + id);
        else localStorage.setItem(prefix + id, original);
      }
      throw Error("無法儲存作答紀錄，請確認瀏覽器的儲存權限與可用空間。");
    }
    for (const id of prepared.keys()) exportPaperCache.delete(id);
    renderSummaryPills();
    renderLevelTabs();
    renderPaperCards();
    renderHistory();
    return "已還原 " + prepared.size + " 份已交卷紀錄。";
  } finally {
    for (const release of releases) release();
  }
}

$("importRecords").onclick = () => $("recordFile").click();
$("recordFile").onchange = async event => {
  const input = event.currentTarget;
  const file = input.files[0];
  if (!file) return;
  input.value = "";
  const trigger = $("importRecords");
  trigger.disabled = true;
  $("notice").textContent = "正在核對試卷與作答紀錄…";
  try { $("notice").textContent = await importRecords(file); }
  catch (err) { $("notice").textContent = err.message; }
  finally { trigger.disabled = false; }
};

const analysisPrompt = "請用繁體中文分析這份 JLPT 作答紀錄，引用題號與日文線索，指出優先複習的題型與練習方法。\n" +
  "「答錯」是選錯選項，「不會」是主動放棄猜題，「未答」是留白。請一併比較答對題與各題耗時。" +
  "耗時只計前景作答時間，平均耗時只計有紀錄的題目。<u>...</u> 標示題目畫線處。";

function summaryTable(heading, rows) {
  const lines = ["| " + heading + " | 題數 | 答對 | 答錯 | 不會 | 未答 | 正確率 | 總耗時（秒） | 平均（秒） |",
    "|---|---:|---:|---:|---:|---:|---:|---:|---:|"];
  for (const [name, s] of rows) {
    lines.push("| " + [name, s.total ?? s.totalQuestions, s.correct, s.wrong, s.unknown, s.blank,
      s.accuracyPct + "%", s.totalTimeSec ?? "未記錄", s.avgTimeSec ?? "未記錄"].join(" | ") + " |");
  }
  return lines.join("\n");
}
function paperMarkdown(paper) {
  const s = paper.summary;
  const blocks = ["## " + paper.level + " " + paper.title + "｜" + paper.modeLabel,
    summaryTable("整卷", [["全卷", s]]),
    summaryTable("科目", s.bySubject.map(row => [row.subject, row])),
    summaryTable("題型", s.byQuestionType.map(row => [row.subject + " " + row.questionType, row]))];
  for (const q of paper.questions) {
    const timeLabel = formatDuration(q.timeMs);
    const blank = q.questionType === 23 ? "空格 " + q.paperRef.number + "｜" : "";
    const choice = typeof q.userChoice === "number" ? "選項 " + q.userChoice + "（" + q.userChoiceText + "）" : q.userChoiceLabel;
    blocks.push("### " + questionLabel(q.paperRef) + "｜" + q.subject + "（題型 " + q.questionType + "）｜" +
      blank + q.statusLabel + (q.uncertain ? "｜作答時不確定" : "") + "｜耗時：" + timeLabel,
      "我的作答：" + choice + "｜正解：選項 " + q.correctChoice + "（" + q.correctChoiceText + "）");
    if (q.instruction) blocks.push("大題說明：" + q.instruction);
    if (q.passage) blocks.push("文章／共用材料：\n" + q.passage);
    if (q.prompt) blocks.push("題幹：" + q.prompt);
    if (q.images.length) blocks.push("附圖：" + q.images.join(", "));
    blocks.push("選項：\n\n" + q.options.map(opt => opt.index + ". " + opt.text).join("\n"));
    if (q.transcript) blocks.push("聽力逐字稿：\n" + q.transcript);
  }
  return blocks.join("\n\n");
}
function formatSinglePaperMarkdown(paper) {
  return analysisPrompt + "\n\n" + paperMarkdown(paper);
}
function formatMultiPaperMarkdown(payload) {
  const s = payload.overallSummary;
  return [analysisPrompt, "## 跨卷彙整（" + s.paperCount + " 卷）", summaryTable("整體", [["全部", s]]),
    summaryTable("試卷", payload.papers.map(p => [p.level + " " + p.title + "（" + p.modeLabel + "）", p.summary])),
    summaryTable("級別", s.byLevel.map(row => [row.level, row])),
    summaryTable("科目", s.bySubject.map(row => [row.subject, row])), ...payload.papers.map(paperMarkdown)].join("\n\n");
}
async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const focus = document.activeElement;
    const field = element("textarea", null, "clipboardField");
    field.value = text;
    field.readOnly = true;
    document.body.append(field);
    try {
      field.select();
      if (!document.execCommand("copy")) throw Error();
    } catch {
      throw Error("無法複製到剪貼簿，請使用「下載 JSON」。");
    } finally {
      field.remove();
      focus?.focus({preventScroll: true});
    }
  }
}
function downloadRecord(payload) {
  const file = new Blob([JSON.stringify(payload, null, 2)], {type: "application/json"});
  const link = element("a");
  link.href = URL.createObjectURL(file);
  link.download = payload.paper ? "jlpt-" + payload.paper.paperId + "-record.json" : "jlpt-all-records.json";
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}
let copyStatusTimer;
function addExportButtons(container, copyLabel, downloadLabel, build) {
  let buttonTimer;
  const copy = button(copyLabel, async () => {
    try {
      const data = await build();
      await copyText(data.paper ? formatSinglePaperMarkdown(data.paper) : formatMultiPaperMarkdown(data));
      $("notice").textContent = "";
      $("copyStatus").textContent = "✓ 已複製到剪貼簿";
      copy.textContent = $("copyStatus").textContent;
      clearTimeout(buttonTimer);
      buttonTimer = setTimeout(() => { copy.textContent = copyLabel; }, 2000);
      clearTimeout(copyStatusTimer);
      copyStatusTimer = setTimeout(() => { $("copyStatus").textContent = ""; }, 2000);
    } catch (err) { $("notice").textContent = err.message; }
  });
  container.append(copy, button(downloadLabel, async () => {
    try {
      $("notice").textContent = "";
      downloadRecord(await build());
    }
    catch (err) { $("notice").textContent = err.message; }
  }));
}

function score(box) {
  const stats = computeResult();
  // 為舊紀錄補存摘要，讓首頁卡片也能顯示正確率
  if (Object.entries(stats).some(([key, value]) => session.result?.[key] !== value)) {
    session.result = stats;
    save();
  }

  const sheet = element("div", null, "scoreSheet");
  const header = element("div", null, "scoreHeader");
  header.append(element("h2", "作答結果"), element("span", modeLabel(session.mode), "modeBadge"));

  // 圓環進度 SVG
  const radius = 44;
  const circumference = 2 * Math.PI * radius;
  const offset = circumference * (1 - stats.accuracy / 100);
  const ringWrap = element("div", null, "scoreRingWrap");
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 108 108");
  svg.setAttribute("class", "scoreRingSvg");
  svg.setAttribute("aria-hidden", "true");
  const bg = document.createElementNS(ns, "circle");
  bg.setAttribute("cx", "54"); bg.setAttribute("cy", "54"); bg.setAttribute("r", String(radius));
  bg.setAttribute("class", "scoreRingBg");
  const fg = document.createElementNS(ns, "circle");
  fg.setAttribute("cx", "54"); fg.setAttribute("cy", "54"); fg.setAttribute("r", String(radius));
  fg.setAttribute("class", "scoreRingFg" + (stats.accuracy >= 70 ? " high" : ""));
  fg.setAttribute("stroke-dasharray", circumference.toFixed(1));
  fg.setAttribute("stroke-dashoffset", offset.toFixed(1));
  svg.append(bg, fg);
  const ringCenter = element("div", null, "scoreRingCenter");
  ringCenter.append(element("span", stats.accuracy + "%", "scorePct"), element("span", "正確率", "scorePctLabel"));
  ringWrap.append(svg, ringCenter);

  const numbers = element("div", null, "scoreNumbers");
  const big = element("div", String(stats.correct), "scoreBig");
  big.append(element("small", " / " + stats.total + " 題答對"));
  const statRow = element("div", null, "scoreStats");
  const makeChip = (dotCls, labelText) => {
    const span = element("span", null, "statChip");
    span.append(element("span", null, "statDot " + dotCls), labelText);
    return span;
  };
  statRow.append(
    makeChip("hit", "答對 " + stats.correct + " 題"),
    makeChip("miss", "答錯 " + stats.wrong + " 題")
  );
  if (session.mode === "practice" || stats.unknown) statRow.append(makeChip("unsure", "不會 " + stats.unknown + " 題"));
  statRow.append(makeChip("blank", "未答 " + stats.blank + " 題"));
  numbers.append(big, statRow);
  const uncertainCount = Object.keys(session.uncertain || {}).length;
  if (uncertainCount) numbers.append(element("p", "⚑ 作答時不確定：" + uncertainCount + " 題", "scoreTiming"));
  if (session.timingEnabled) numbers.append(element("p", "總作答時間 " + formatDuration(stats.totalTimeMs) +
    " · 平均每題 " + formatDuration(stats.avgTimeMs), "scoreTiming"));

  const hero = element("div", null, "scoreHero");
  hero.append(ringWrap, numbers);

  const subjectList = element("div", null, "subjectList");
  for (const [s, name] of subjects.entries()) {
    const rows = exam.items.flatMap((item, i) => item.subject === s ? [questionResult(session, item, i)] : []);
    if (!rows.length) continue;
    const {correct: hits, accuracyPct: pct, totalTimeMs, avgTimeMs} = summarizeQuestions(rows);
    const row = element("div", null, "subjectRow");
    const track = element("div", null, "subjectBarTrack");
    track.setAttribute("role", "progressbar");
    track.setAttribute("aria-label", name + "答對比例");
    track.setAttribute("aria-valuenow", String(hits));
    track.setAttribute("aria-valuemax", String(rows.length));
    const fill = element("div", null, "subjectBarFill" + (pct >= 70 ? " high" : ""));
    fill.style.inlineSize = pct + "%";
    track.append(fill);
    row.append(
      element("strong", name),
      track,
      element("span", hits + " / " + rows.length + "（" + pct + "%）", "subjectNums")
    );
    if (session.timingEnabled) {
      row.append(element("small", "總計 " + formatDuration(totalTimeMs) + " · 平均每題 " +
        formatDuration(avgTimeMs), "subjectTiming"));
    }
    subjectList.append(row);
  }

  const actions = element("div", null, "actions");
  actions.append(button("逐題檢討 →", () => selectReview("all", true), "primary"));
  const needsReview = reviewIndices("needsReview").length;
  if (needsReview) actions.append(button("檢討需複習題（" + needsReview + "）", () => selectReview("needsReview", true)));
  actions.append(
    ...["exam", "practice"].map(mode =>
      button("重新作答（" + modeLabel(mode) + "）", () => restartPaper(exam.id, mode)))
  );

  const bar = element("div", null, "exportBar");
  bar.append(element("strong", "匯出結構化紀錄（含完整題目與耗時，方便貼給 AI 分析）"));
  const exports = element("div", null, "recordActions");
  addExportButtons(exports, "複製 AI 分析文字", "下載 JSON",
    () => exportPayload([buildPaperExportData(exam, session)], false));
  bar.append(exports);
  sheet.append(header, hero, subjectList, bar, actions);
  box.append(sheet);
}

async function prepareListening(start, timing) {
  const paper = exam;
  const isCurrent = () => start.isConnected && exam === paper;
  start.disabled = true;
  timing.textContent = "正在讀取錄音時長…";
  const probe = new Audio();
  probe.preload = "metadata";
  try {
    const lengths = [];
    for (const path of paper.listeningTracks) {
      if (!isCurrent()) return;
      const duration = await new Promise((resolve, reject) => {
        probe.onloadedmetadata = () => resolve(probe.duration);
        probe.onerror = reject;
        probe.src = media(path);
      });
      if (!Number.isFinite(duration) || duration <= 0) throw Error();
      lengths.push(Math.ceil(duration * 1000));
    }
    if (!isCurrent()) return;
    if (!lengths.length) throw Error();
    for (let i = lengths.length - 2; i >= 0; i--) lengths[i] += lengths[i + 1];
    paper.listeningRemainingMs = lengths;
    const limit = Math.max(officialMinutes[levelOf(paper.id)].listening * 60000, lengths[0] + listeningGraceMs);
    paper.minutes.listening = limit / 60000;
    timing.textContent = "聽解作答時限：" + formatDuration(limit);
    start.textContent = "開始聽解 →";
    start.onclick = () => { transition("listening"); playClip(); };
  } catch {
    if (!isCurrent()) return;
    timing.textContent = "無法讀取聽解錄音，請重試。";
    start.textContent = "重新讀取錄音";
    start.onclick = () => prepareListening(start, timing);
  } finally {
    probe.onerror = probe.onloadedmetadata = null;
    probe.removeAttribute("src");
    probe.load();
    if (isCurrent()) start.disabled = false;
  }
}

async function testVolume(event) {
  const control = event.currentTarget;
  control.disabled = true;
  control.textContent = "正在播放測試音";
  let context;
  try {
    context = new AudioContext();
    await context.resume();
    if (!control.isConnected || session?.stage !== "break") return;
    const tone = context.createOscillator(), gain = context.createGain();
    const now = context.currentTime;
    gain.gain.setValueAtTime(0, now);
    gain.gain.linearRampToValueAtTime(0.12, now + 0.04);
    gain.gain.linearRampToValueAtTime(0, now + 0.5);
    tone.connect(gain).connect(context.destination);
    const ended = new Promise(resolve => { tone.onended = resolve; });
    tone.start(now);
    tone.stop(now + 0.5);
    await ended;
    control.textContent = "播放測試音";
  } catch {
    control.textContent = "測試音未能播放，重試";
  } finally {
    if (context) await context.close();
    control.disabled = false;
  }
}

function renderBreak(box) {
  const card = element("div", null, "breakCard");
  if (session.stage === "grammarBreak") {
    card.append(
      element("h2", "準備開始文法・讀解"),
      element("p", "文字・語彙答案已鎖定。按下開始後，文法・讀解共用 " + exam.minutes.grammarReading + " 分鐘。"),
      button("開始文法・讀解 →", () => transition("grammarReading"), "primary")
    );
    box.append(card);
    return;
  }
  card.append(
    element("h2", "準備開始聽解"),
    element("p", (exam.listen ? "筆試階段已結束並鎖定答案。" : "") + "點擊下方按鈕後將開始聽解計時並播放錄音。")
  );
  const list = element("ul", null, "breakChecklist");
  const timing = element("li");
  const volume = element("li", "開始前請確認喇叭或耳機音量。");
  volume.append(button("播放測試音", testVolume, "link"));
  const start = element("button", "開始聽解 →", "primary");
  start.type = "button";
  list.append(
    timing,
    volume,
    element("li", session.mode === "practice" ? "練習時可暫停錄音，計時會繼續。" : "模擬考全程連播，無法暫停，可自由切換題目。"),
    element("li", "全部錄音播畢 5 秒後自動交卷。離開試卷或重新整理後，聽解須從第一題重新作答。")
  );
  card.append(list, start);
  box.append(card);
  prepareListening(start, timing);
}

/* ==========================================================================
   主畫面渲染函式
   ========================================================================== */

function renderLegend() {
  const legend = $("sheetLegend");
  legend.replaceChildren();
  const makeItem = (cls, text) => {
    const span = element("span", null, "legendItem");
    span.append(element("span", null, "legendDot" + (cls ? " " + cls : "")), text);
    return span;
  };
  if (review) {
    legend.append(makeItem("correct", "答對"), makeItem("wrong", "答錯"));
  } else {
    legend.append(makeItem("answered", "已答"));
  }
  if (session.mode === "practice" || (review && Object.values(session.answers).includes(UNKNOWN_CHOICE)))
    legend.append(makeItem("unknown", "不會"));
  legend.append(makeItem("uncertain", "不確定"));
  legend.append(makeItem("", "未答"));
}

function updateAnswerTile(tile, index) {
  if (!tile) return;
  const status = answerStatus(session.answers[index], exam.items[index].answer);
  const marked = Boolean(session.uncertain?.[index]);
  const answered = status === "correct" || status === "wrong";
  tile.classList.toggle("answered", answered && !review);
  tile.classList.toggle("correct", status === "correct" && review);
  tile.classList.toggle("wrong", status === "wrong" && review);
  tile.classList.toggle("unknown", status === "unknown");
  tile.classList.toggle("uncertain", marked);
  tile.classList.toggle("isFilteredOut", review && !matchesReview(index, reviewFilter));
  tile.title = (answered && !review ? "已答" : statusLabels[status]) + (marked ? " · 不確定" : "");
  if (review && session.timingEnabled) tile.title += " · 耗時 " + formatDuration(session.questionTimes?.[index]);
  const item = exam.items[index];
  tile.setAttribute("aria-label", subjects[item.subject] + " " + questionLabel(item.paperRef) + "，" + tile.title);
}

function render({preserveDialogs = false} = {}) {
  if (expire()) return;
  if (!preserveDialogs) {
    closeLightbox();
  }
  const box = $("question"), map = $("map"), grid = $("deskGrid");
  box.replaceChildren();
  map.replaceChildren();
  box.classList.remove("splitMode");
  grid.classList.remove("hasSplit", "hasListeningPicture");

  $("examLevelBadge").textContent = levelOf(exam.id);
  $("examTitle").textContent = label(exam.id);
  const stage = session.stage;
  updateReviewBar();
  const variant = part(exam.id);
  $("phaseInfo").textContent = (session.mode === "practice" ? "練習模式 · " : "") + ({
    vocabulary: writtenNames.vocabulary,
    grammarBreak: "文字・語彙已結束",
    grammarReading: writtenNames.grammarReading,
    written: variant ? "筆試 · 語彙／文法" : "筆試 · 語彙／文法／讀解",
    break: exam.listen ? "筆試已結束" : "準備聽解",
    listening: "聽解測驗中",
    practice: "部分練習（不限時）",
    done: review ? "逐題檢討" : "成績總覽"
  })[stage];

  const item = exam.items[session.index];
  const listening = stage === "listening";
  const picturePage = listening && desktopDesk.matches &&
    (item.q.image || item.parents.some(parent => parent.image));
  if (listening) {
    setListeningTrack(Math.max(0, listeningTrackIndex()));
  } else {
    setTrack(review || stage === "practice" ? item.audio : null, variant ? "大題聽力" : "本題聽力");
  }
  updatePlayback();
  $("countdownControl").hidden = !session.deadline && !listening;
  showTime();

  const showMap = !isBreak(stage) && (stage !== "done" || review);
  $("answerSheet").hidden = !showMap;

  if (stage === "done" && !review) {
    $("progressFill").style.inlineSize = "100%";
    return score(box);
  }
  if (isBreak(stage)) {
    $("count").textContent = "";
    $("progressFill").style.inlineSize = "100%";
    return renderBreak(box);
  }

  // 長文讀解 / 共用文章 -> 左右並排模式；一般題目 / 聽解 -> 單欄紙卷模式
  const useSplit = !listening && hasReadingPassage(item);
  if (useSplit) {
    box.classList.add("splitMode");
    grid.classList.add("hasSplit");
    renderSplitQuestion(box, session.index);
  } else {
    lastPassageKey = null;
    lastPassageScroll = 0;
    const wrap = element("div", null, picturePage ? "listeningPage" : "singleWrap");
    if (picturePage) {
      grid.classList.add("hasListeningPicture");
      if (item.group.title) wrap.append(japanese(item.group.title, "instruction"));
      const content = element("div", null, "listeningContent");
      const figures = element("div", null, "listeningFigures");
      answerCard(content, session.index, false, figures);
      if (figures.childElementCount) content.prepend(figures);
      wrap.append(content);
    } else {
      answerCard(wrap, session.index, true);
    }
    navigation(wrap);
    box.append(wrap);
  }

  const [lo, hi] = bounds();
  updateAnsweredCount();
  renderLegend();

  let mapLabel, tiles;
  for (let i = lo; i < hi; i++) {
    const {subject, paperRef} = exam.items[i];
    const heading = subjects[subject] + (paperRef.group ? "・問題 " + paperRef.group : "");
    if (mapLabel !== heading) {
      mapLabel = heading;
      tiles = element("div", null, "tiles");
      map.append(element("p", heading, "mapLabel"), tiles);
    }
    const tile = button(paperNumber(paperRef), () => {
      if (review && !matchesReview(i, reviewFilter)) reviewFilter = "all";
      if (smallScreen.matches) $("answerSheet").open = false;
      jump(i);
    }, "tile");
    tile.id = "tile-" + i;
    updateAnswerTile(tile, i);
    if (i === session.index) {
      tile.classList.add("current");
      tile.setAttribute("aria-current", "step");
    }
    tiles.append(tile);
  }
  updateListeningCountdown();
}

/* ==========================================================================
   事件綁定與初始化
   ========================================================================== */

const smallScreen = matchMedia("(max-width: 780px)");
const desktopDesk = matchMedia("(min-width: 1021px)");
const deskHeader = document.querySelector(".deskHeader");
const deskBarSizes = new ResizeObserver(entries => {
  for (const {target} of entries) {
    const property = target === deskHeader ? "--header-height" : "--sound-height";
    $("desk").style.setProperty(property, target.offsetHeight + "px");
  }
});
deskBarSizes.observe(deskHeader);
deskBarSizes.observe($("sound"));
desktopDesk.addEventListener("change", () => {
  if (session?.stage === "listening") render({preserveDialogs: true});
});
$("answerSheet").open = !smallScreen.matches;
smallScreen.addEventListener("change", () => { $("answerSheet").open = !smallScreen.matches; });

try { applyFont(localStorage.getItem(fontKey) || "md"); }
catch { applyFont("md"); }

try { applyTheme(localStorage.getItem(themeKey)); } catch { applyTheme("light"); }
try { showCountdown.checked = localStorage.getItem(countdownKey) !== "false"; } catch {}
showCountdown.onchange = () => {
  try { localStorage.setItem(countdownKey, String(showCountdown.checked)); } catch {}
  tick();
};
for (const btn of document.querySelectorAll(".themeControl button")) {
  btn.onclick = () => {
    applyTheme(btn.dataset.theme);
    try { localStorage.setItem(themeKey, btn.dataset.theme); } catch {}
  };
}
for (const btn of $("reviewBar").querySelectorAll("[data-review]"))
  btn.onclick = () => selectReview(btn.dataset.review);

function selectMode(mode) {
  selectedMode = mode === "practice" ? "practice" : "exam";
  for (const btn of $("examModes").children) {
    const active = btn.dataset.mode === selectedMode;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-pressed", String(active));
  }
}
try { selectMode(localStorage.getItem(modeKey)); } catch {}
$("examModes").onclick = event => {
  const btn = event.target.closest(".modeBtn");
  if (!btn) return;
  selectMode(btn.dataset.mode);
  try { localStorage.setItem(modeKey, selectedMode); } catch {}
};

for (const btn of document.querySelectorAll(".fontBtn")) {
  btn.onclick = () => applyFont(btn.dataset.font);
}

$("lightboxClose").onclick = closeLightbox;
$("lightbox").onclick = e => {
  if (e.target === $("lightbox")) closeLightbox();
};

window.addEventListener("storage", event => {
  if (event.storageArea === localStorage && (event.key === countdownKey || event.key === null)) {
    showCountdown.checked = event.newValue !== "false";
    tick();
  }
  if (event.storageArea === localStorage && (event.key === themeKey || event.key === null)) applyTheme(event.newValue);
  if (event.storageArea === localStorage && event.key === modeKey) selectMode(event.newValue);
  if (event.storageArea === localStorage && event.key?.startsWith(prefix) && !$("home").hidden) {
    const focused = document.activeElement;
    const wasPaper = $("paperList").contains(focused);
    const wasRecord = $("previous").contains(focused);
    renderSummaryPills();
    renderPaperCards();
    renderHistory();
    if (wasPaper || wasRecord) {
      const fallback = wasPaper ? $("statusFilters").querySelector(".active") : $("historyHeading");
      ($(focused.id) || fallback).focus({preventScroll: true});
    }
  }
});

function confirmListeningUnload(event) {
  event.preventDefault();
  event.returnValue = true;
}

$("homeBtn").onclick = async () => {
  const prevId = exam?.id;
  if (session?.stage === "listening") {
    const record = session;
    const confirmed = await askConfirmation("離開這輪聽解？",
      "返回後會清空本輪聽解的答案、標記與作答進度，筆試紀錄會保留。下次須從第一題重新開始聽解。",
      "清空聽解並返回", {cancel: "繼續作答", destructive: true});
    if (!confirmed || session !== record || session.stage !== "listening" || expire()) return;
  }
  home(prevId);
  if (prevId) {
    const card = $("paperList").querySelector('[data-paper-id="' + prevId + '"]');
    card?.focus({preventScroll: true});
  }
};

$("levels").onchange = () => {
  const checked = $("levels").querySelector("input:checked");
  if (!checked) return;
  selectedLevel = checked.value;
  renderPaperCards();
};

$("statusFilters").onclick = e => {
  const btn = e.target.closest(".filterBtn");
  if (!btn) return;
  statusFilter = btn.dataset.filter;
  renderPaperCards();
};

$("playPause").onclick = () => {
  if (expire()) return;
  if ($("player").paused || playbackFailed || $("player").error) playClip();
  else if (session?.mode === "practice") $("player").pause();
};

$("player").onplay = () => {
  const player = $("player");
  if (session?.stage === "listening" && session.mode === "practice" && !player.paused) {
    // Between play and pause, charge only the time the recording advances.
    practicePlayback = {position: player.currentTime, remainingMs: session.deadline - Date.now()};
  }
  updatePlayback();
};
for (const btn of $("reviewAudio").querySelectorAll("[data-seek]")) {
  btn.onclick = () => {
    const player = $("player");
    if (session?.stage !== "listening" && Number.isFinite(player.duration))
      player.currentTime = Math.max(0, Math.min(player.duration, player.currentTime + Number(btn.dataset.seek)));
  };
}
for (const btn of $("reviewAudio").querySelectorAll("[data-rate]")) {
  btn.onclick = () => {
    if (session?.stage === "listening") return;
    playbackRate = Number(btn.dataset.rate);
    $("player").defaultPlaybackRate = playbackRate;
    $("player").playbackRate = playbackRate;
  };
}
$("player").onratechange = () => {
  const player = $("player");
  playbackRate = session?.stage === "listening" ? 1 : player.playbackRate;
  if (player.defaultPlaybackRate !== playbackRate) player.defaultPlaybackRate = playbackRate;
  if (player.playbackRate !== playbackRate) player.playbackRate = playbackRate;
  for (const btn of $("reviewAudio").querySelectorAll("[data-rate]"))
    btn.setAttribute("aria-pressed", String(Number(btn.dataset.rate) === playbackRate));
};
$("player").onpause = () => {
  const player = $("player");
  if (player.paused) {
    accountForPracticeBuffering();
    practicePlayback = null;
  }
  if (session?.stage === "listening" && session.mode !== "practice" &&
      activeTrack && player.readyState && player.paused && !player.ended && !player.error && !playbackFailed) {
    playClip();
  }
  updatePlayback();
  savePosition();
};
$("player").onended = () => {
  if (session?.stage !== "listening" || !$("player").ended || session.advanceAt || expire()) return;
  const index = listeningTrackIndex(activeTrack);
  if (index < 0) return;
  const next = exam.listeningTracks[index + 1];
  if (next) {
    session.track = media(next);
    session.position = 0;
    setListeningTrack(index + 1);
    save();
    playClip();
    return;
  }
  session.track = activeTrack;
  session.advanceAt = Date.now() + listeningGraceMs;
  session.deadline = Math.max(session.deadline, session.advanceAt);
  save();
  updatePlayback();
  showTime();
  updateListeningCountdown();
};
for (const event of ["loadeddata", "waiting", "playing", "canplay", "error"])
  $("player").addEventListener(event, updatePlayback);
$("player").ontimeupdate = () => {
  if (session?.stage === "listening") updateSoundTime();
  if (session && session.stage !== "listening" && Math.abs($("player").currentTime - session.position) >= 3) savePosition();
};

// 鍵盤快捷鍵（作答與檢討時有效，不干擾輸入元件）
window.addEventListener("keydown", e => {
  if ($("desk").hidden || !exam || !session) return;
  if ($("lightbox").open || $("confirmation").open || document.activeElement?.isContentEditable) return;
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  const tag = document.activeElement?.tagName;
  const onFlag = document.activeElement?.matches(".uncertainty input");
  if (e.defaultPrevented || tag === "AUDIO" || (tag === "INPUT" && !onFlag) || tag === "TEXTAREA" || tag === "SELECT") return;

  const stage = session.stage;
  if (isBreak(stage) || (stage === "done" && !review)) return;

  if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
    const index = adjacentQuestion(e.key === "ArrowLeft" ? -1 : 1);
    e.preventDefault();
    if (index !== undefined) jump(index);
    return;
  }

  if (!review && !e.shiftKey && e.key.toLowerCase() === "f") {
    const flag = $("question").querySelector(".uncertainty input");
    if (flag) {
      e.preventDefault();
      if (!e.repeat) flag.click();
    }
    return;
  }

  const unknown = e.key === "0" && session.mode === "practice";
  if (!review && (unknown || /^[1-4]$/.test(e.key))) {
    const idx = unknown ? UNKNOWN_CHOICE : Number(e.key) - 1;
    const choiceBtn = $("question").querySelector('.choices [data-choice-index="' + idx + '"]');
    if (choiceBtn && !choiceBtn.disabled) {
      e.preventDefault();
      choiceBtn.click();
    }
  }
});

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") {
    flushQuestionTime();
    if (exam && session && session.stage !== "done") save();
  } else if (exam && session && !expire()) syncQuestionTimer();
});

window.addEventListener("pagehide", () => {
  if (exam) home(exam.id);
});

setInterval(tick, 500);

json("/api/papers").then(ids => {
  if (!ids.length) throw Error("題庫中找不到試卷");
  papers = ids;
  $("notice").textContent = "";
  home(ids.includes("2024-07_N3") ? "2024-07_N3" : ids[0]);
}).catch(err => {
  $("notice").textContent = String(err);
});
