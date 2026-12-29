/**
 * 多益單字表 - PWA 雙向同步＆資料庫 CRUD API (Google Apps Script v5)
 *
 * 安裝位置：
 *   打開《多益單字表》→ 上方選單「擴充功能」→「Apps Script」→ 全部取代 Code.gs
 *
 * 支援分頁：
 *   - Vocabulary (9 欄：熟悉度, 主題分類, 單字, 詞性, US音標, 中文解釋, 例句, 例句翻譯, 來源批次)
 *   - Grammar    (7 欄：來源單元, 文法主題, 規則／關鍵字, 核心句型／對應時態, 考點備註與陷阱提醒, 多益範例與解析, 規則ID)
 *   - Quiz       (選配；若未來自行建立此分頁，PWA 會自動啟用「雲端題庫」練習模式)
 *
 * 安全設定：
 *   建議於左側「專案設定 → 指令碼屬性」新增 SYNC_TOKEN；
 *   若尚未設定屬性，則退回讀取下方 FALLBACK_SYNC_TOKEN。
 */

const VOCAB_SHEET = "Vocabulary";
const GRAMMAR_SHEET = "Grammar";
const QUIZ_SHEET = "Quiz";
const VALID_STATUSES = ["🔴 不熟", "🟡 模糊", "🟢 已熟"];

// ⚠️ 請務必改成只有你知道的通關密碼（或改設於「指令碼屬性 → SYNC_TOKEN」）
const FALLBACK_SYNC_TOKEN = "ame58610027";

function getSyncToken_() {
  var prop = PropertiesService.getScriptProperties().getProperty("SYNC_TOKEN");
  return String(prop || FALLBACK_SYNC_TOKEN || "").trim();
}

function isTokenPlaceholder_(token) {
  return !token || token === "請改成你的自訂通關密碼";
}

function jsonOut_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function cleanLine_(val) {
  return String(val == null ? "" : val).replace(/[\r\n]+/g, " ").trim();
}

// 保留多行文字（文法範例／備註可能有換行）
function cleanMultiline_(val) {
  return String(val == null ? "" : val).replace(/\r\n/g, "\n").trim();
}

// 與 Python toeic_commute_edge_tts_v4.py 與前端 index.html 完全一致
function primaryPos_(posStr) {
  var cleaned = cleanLine_(posStr).toLowerCase();
  if (!cleaned) return "";
  return cleaned.split(/[\/,；;\s]+/)[0];
}

function makeVocabKey_(word, posStr) {
  return cleanLine_(word).toLowerCase() + "||" + primaryPos_(posStr);
}

function computeDigestHex_(text) {
  var bytes = Utilities.computeDigest(
    Utilities.DigestAlgorithm.MD5,
    String(text || ""),
    Utilities.Charset.UTF_8
  );
  var out = "";
  for (var i = 0; i < bytes.length; i++) {
    var v = (bytes[i] < 0) ? bytes[i] + 256 : bytes[i];
    out += ("0" + v.toString(16)).slice(-2);
  }
  return out.slice(0, 12);
}

function getHeaderMap_(sheet) {
  var lastCol = sheet.getLastColumn();
  if (lastCol < 1) return {};
  var headers = sheet.getRange(1, 1, 1, lastCol).getValues()[0];
  var map = {};
  for (var c = 0; c < headers.length; c++) {
    var h = cleanLine_(headers[c]);
    if (h) map[h] = c; // 0-based
  }
  return map;
}

function readSheetValues_(sheet) {
  if (!sheet) return { headers: [], map: {}, rows: [] };
  var lastRow = sheet.getLastRow();
  var lastCol = sheet.getLastColumn();
  if (lastRow < 1 || lastCol < 1) return { headers: [], map: {}, rows: [] };
  var headers = sheet.getRange(1, 1, 1, lastCol).getValues()[0].map(cleanLine_);
  var map = {};
  for (var c = 0; c < headers.length; c++) {
    if (headers[c]) map[headers[c]] = c;
  }
  var rows = (lastRow >= 2) ? sheet.getRange(2, 1, lastRow - 1, lastCol).getValues() : [];
  return { headers: headers, map: map, rows: rows };
}

function valAt_(row, idx, multiline) {
  if (idx == null || idx < 0 || idx >= row.length) return "";
  return multiline ? cleanMultiline_(row[idx]) : cleanLine_(row[idx]);
}

function parseVocabItems_(data) {
  var m = data.map;
  var items = [];
  for (var i = 0; i < data.rows.length; i++) {
    var row = data.rows[i];
    var word = valAt_(row, m["單字"], false);
    if (!word) continue;
    var pos = valAt_(row, m["詞性"], false);
    items.push({
      key: makeVocabKey_(word, pos),
      rowNum: i + 2,
      status: valAt_(row, m["熟悉度"], false) || "🔴 不熟",
      category: valAt_(row, m["主題分類"], false),
      word: word,
      pos: pos,
      posKey: primaryPos_(pos),
      ipa: valAt_(row, m["US音標"], false),
      zh: valAt_(row, m["中文解釋"], true),
      ex: valAt_(row, m["例句"], true),
      exzh: valAt_(row, m["例句翻譯"], true),
      batch: valAt_(row, m["來源批次"], false)
    });
  }
  return items;
}

function parseGrammarItems_(data) {
  var m = data.map;
  var items = [];
  for (var i = 0; i < data.rows.length; i++) {
    var row = data.rows[i];
    var rule = valAt_(row, m["規則／關鍵字"], true);
    var topic = valAt_(row, m["文法主題"], false);
    var unit = valAt_(row, m["來源單元"], false);
    if (!rule && !topic && !unit) continue;
    var id = valAt_(row, m["規則ID"], false) || ("ROW-" + (i + 2));
    items.push({
      id: id,
      rowNum: i + 2,
      unit: unit,
      topic: topic,
      rule: rule,
      pattern: valAt_(row, m["核心句型／對應時態"], true),
      trap: valAt_(row, m["考點備註與陷阱提醒"], true),
      example: valAt_(row, m["多益範例與解析"], true)
    });
  }
  return items;
}

function parseQuizItems_(data) {
  if (!data || !data.rows || data.rows.length === 0) return [];
  var m = data.map;
  var items = [];
  for (var i = 0; i < data.rows.length; i++) {
    var row = data.rows[i];
    var q = valAt_(row, m["題幹"], true);
    if (!q) continue;
    items.push({
      id: valAt_(row, m["題目ID"], false) || ("Q-" + (i + 2)),
      rowNum: i + 2,
      topic: valAt_(row, m["單元／考點"], false),
      question: q,
      options: [
        valAt_(row, m["選項A"], false),
        valAt_(row, m["選項B"], false),
        valAt_(row, m["選項C"], false),
        valAt_(row, m["選項D"], false)
      ],
      answer: valAt_(row, m["正解"], false).toUpperCase(),
      explanation: valAt_(row, m["解析"], true),
      wrongCount: Number(valAt_(row, m["錯誤次數"], false) || 0) || 0,
      lastAnswered: valAt_(row, m["上次作答"], false)
    });
  }
  return items;
}

function buildMeta_(vocabItems, grammarItems, quizItems, grammarHasRuleId) {
  var vHash = computeDigestHex_(JSON.stringify(vocabItems));
  var gHash = computeDigestHex_(JSON.stringify(grammarItems));
  var qHash = computeDigestHex_(JSON.stringify(quizItems));
  var version = computeDigestHex_(vHash + "|" + gHash + "|" + qHash);
  return {
    version: version,
    vocabHash: vHash,
    grammarHash: gHash,
    quizHash: qHash,
    vocabCount: vocabItems.length,
    grammarCount: grammarItems.length,
    quizCount: quizItems.length,
    grammarHasRuleId: Boolean(grammarHasRuleId)
  };
}

function ensureRuleIdColumn_(sheet) {
  var hMap = getHeaderMap_(sheet);
  if (hMap["規則ID"] != null) return hMap;
  var nextCol = sheet.getLastColumn() + 1;
  sheet.getRange(1, nextCol).setValue("規則ID");
  var data = readSheetValues_(sheet);
  var unitIdx = data.map["來源單元"];
  var idIdx = data.map["規則ID"];
  var counters = {};
  for (var i = 0; i < data.rows.length; i++) {
    var existingId = valAt_(data.rows[i], idIdx, false);
    if (existingId) continue;
    var unit = valAt_(data.rows[i], unitIdx, false);
    var digits = unit.replace(/\D+/g, "");
    var prefix = digits ? ("G" + ("0" + digits).slice(-2)) : "GXX";
    counters[prefix] = (counters[prefix] || 0) + 1;
    var newId = prefix + "-" + ("0" + counters[prefix]).slice(-2);
    sheet.getRange(i + 2, idIdx + 1).setValue(newId);
  }
  return getHeaderMap_(sheet);
}

function generateNextRuleId_(rows, idIdx, unitName) {
  var digits = cleanLine_(unitName).replace(/\D+/g, "");
  var prefix = digits ? ("G" + ("0" + digits).slice(-2)) : "GXX";
  var used = {};
  var maxNum = 0;
  var re = new RegExp("^" + prefix + "-(\\d+)$", "i");
  for (var i = 0; i < rows.length; i++) {
    var id = valAt_(rows[i], idIdx, false);
    if (!id) continue;
    used[id.toUpperCase()] = true;
    var match = id.match(re);
    if (match) {
      var n = parseInt(match[1], 10);
      if (n > maxNum) maxNum = n;
    }
  }
  var nextNum = maxNum + 1;
  var candidate;
  do {
    candidate = prefix + "-" + (nextNum < 10 ? "0" + nextNum : String(nextNum));
    nextNum++;
  } while (used[candidate.toUpperCase()]);
  return candidate;
}

function ensureVocabDropdown_(sheet, rowNum, statusIdx) {
  if (statusIdx == null || statusIdx < 0) return;
  try {
    var rule = SpreadsheetApp.newDataValidation()
      .requireValueInList(VALID_STATUSES, true)
      .setAllowInvalid(false)
      .build();
    sheet.getRange(rowNum, statusIdx + 1).setDataValidation(rule);
  } catch (err) {
    // 忽略驗證套用錯誤，避免影響資料寫入
  }
}

function getAllSnapshot_(ss) {
  var vSheet = ss.getSheetByName(VOCAB_SHEET);
  var gSheet = ss.getSheetByName(GRAMMAR_SHEET);
  var qSheet = ss.getSheetByName(QUIZ_SHEET);
  var vData = readSheetValues_(vSheet);
  var gData = readSheetValues_(gSheet);
  var qData = readSheetValues_(qSheet);
  var vItems = parseVocabItems_(vData);
  var gItems = parseGrammarItems_(gData);
  var qItems = parseQuizItems_(qData);
  var meta = buildMeta_(vItems, gItems, qItems, gData.map["規則ID"] != null);
  return {
    vSheet: vSheet,
    gSheet: gSheet,
    qSheet: qSheet,
    vData: vData,
    gData: gData,
    qData: qData,
    vItems: vItems,
    gItems: gItems,
    qItems: qItems,
    meta: meta
  };
}

/**
 * GET 端點：
 * - ?action=ping&token=xxx    → 連線測試、驗證密碼與資料庫筆數
 * - ?action=meta&token=xxx    → 輕量版本雜湊檢查（有變動才重抓）
 * - ?action=all&token=xxx     → 一次拉取 Vocabulary + Grammar (+ Quiz)
 * - ?action=vocab&token=xxx   → 只拉取 Vocabulary
 * - ?action=grammar&token=xxx → 只拉取 Grammar
 * - ?action=quiz&token=xxx    → 只拉取 Quiz（不存在時回傳空陣列）
 * - ?action=status&token=xxx  → 向下相容 Python v4 腳本（只回傳熟悉度對照）
 */
function doGet(e) {
  var params = (e && e.parameter) ? e.parameter : {};
  var action = cleanLine_(params.action || "ping").toLowerCase();
  var suppliedToken = cleanLine_(params.token || "");
  var expectedToken = getSyncToken_();

  if (isTokenPlaceholder_(expectedToken)) {
    return jsonOut_({
      ok: false,
      error: "請先在 Apps Script 設定 SYNC_TOKEN（建議於「專案設定 → 指令碼屬性」新增）。"
    });
  }

  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var vSheet = ss.getSheetByName(VOCAB_SHEET);
  if (!vSheet) {
    return jsonOut_({ ok: false, error: "找不到工作表：" + VOCAB_SHEET });
  }

  if (action === "ping") {
    var hasToken = Boolean(suppliedToken);
    if (hasToken && suppliedToken !== expectedToken) {
      return jsonOut_({ ok: false, error: "通關密碼 (token) 錯誤。" });
    }
    var gSheet = ss.getSheetByName(GRAMMAR_SHEET);
    var gHeaders = gSheet ? getHeaderMap_(gSheet) : {};
    var qSheet = ss.getSheetByName(QUIZ_SHEET);
    return jsonOut_({
      ok: true,
      action: "ping",
      sheet: VOCAB_SHEET,
      rowCount: Math.max(0, vSheet.getLastRow() - 1),
      vocabCount: Math.max(0, vSheet.getLastRow() - 1),
      grammarCount: gSheet ? Math.max(0, gSheet.getLastRow() - 1) : 0,
      quizCount: qSheet ? Math.max(0, qSheet.getLastRow() - 1) : 0,
      grammarHasRuleId: gHeaders["規則ID"] != null,
      tokenVerified: hasToken && (suppliedToken === expectedToken),
      serverTime: new Date().toISOString()
    });
  }

  if (suppliedToken !== expectedToken) {
    return jsonOut_({ ok: false, error: "通關密碼 (token) 錯誤。" });
  }

  if (action === "status") {
    var vData = readSheetValues_(vSheet);
    var statusIdx = vData.map["熟悉度"];
    var wordIdx = vData.map["單字"];
    var posIdx = vData.map["詞性"];
    if (statusIdx == null || wordIdx == null) {
      return jsonOut_({ ok: false, error: "工作表缺少必要欄位：熟悉度 / 單字" });
    }
    var statusMap = {};
    for (var i = 0; i < vData.rows.length; i++) {
      var w = valAt_(vData.rows[i], wordIdx, false);
      if (!w) continue;
      var p = valAt_(vData.rows[i], posIdx, false);
      statusMap[makeVocabKey_(w, p)] = valAt_(vData.rows[i], statusIdx, false);
    }
    return jsonOut_({
      ok: true,
      action: "status",
      count: Object.keys(statusMap).length,
      items: statusMap,
      serverTime: new Date().toISOString()
    });
  }

  if (action === "meta") {
    var snapM = getAllSnapshot_(ss);
    return jsonOut_(Object.assign({
      ok: true,
      action: "meta",
      serverTime: new Date().toISOString()
    }, snapM.meta));
  }

  if (action === "all") {
    var snapA = getAllSnapshot_(ss);
    return jsonOut_(Object.assign({
      ok: true,
      action: "all",
      vocab: snapA.vItems,
      grammar: snapA.gItems,
      quiz: snapA.qItems,
      serverTime: new Date().toISOString()
    }, snapA.meta));
  }

  if (action === "vocab") {
    var snapV = getAllSnapshot_(ss);
    return jsonOut_(Object.assign({
      ok: true,
      action: "vocab",
      count: snapV.vItems.length,
      items: snapV.vItems,
      serverTime: new Date().toISOString()
    }, snapV.meta));
  }

  if (action === "grammar") {
    var snapG = getAllSnapshot_(ss);
    return jsonOut_(Object.assign({
      ok: true,
      action: "grammar",
      count: snapG.gItems.length,
      items: snapG.gItems,
      serverTime: new Date().toISOString()
    }, snapG.meta));
  }

  if (action === "quiz") {
    var snapQ = getAllSnapshot_(ss);
    return jsonOut_(Object.assign({
      ok: true,
      action: "quiz",
      count: snapQ.qItems.length,
      items: snapQ.qItems,
      serverTime: new Date().toISOString()
    }, snapQ.meta));
  }

  return jsonOut_({ ok: false, error: "不支援的 action：" + action });
}

/**
 * POST 端點（前端請使用 Content-Type: text/plain;charset=utf-8 避開 CORS 預檢）：
 * - action="sync"（或省略 action 且帶 changes 陣列）→ 批次更新熟悉度（相容 Python v4）
 * - action="upsert_vocab"   → 新增或編輯 Vocabulary 單字（依 word||primaryPos 防重複）
 * - action="upsert_grammar" → 新增或編輯 Grammar 文法規則（依 規則ID 穩定對應，自動配發新 ID）
 * - action="log_quiz"       → （選配）若存在 Quiz 分頁，更新錯誤次數與上次作答
 */
function doPost(e) {
  var expectedToken = getSyncToken_();
  if (isTokenPlaceholder_(expectedToken)) {
    return jsonOut_({
      ok: false,
      error: "請先在 Apps Script 設定 SYNC_TOKEN（建議於「專案設定 → 指令碼屬性」新增）。"
    });
  }

  var raw = (e && e.postData && e.postData.contents) ? e.postData.contents : "";
  if (!raw) {
    return jsonOut_({ ok: false, error: "未收到請求內容 (postData is empty)。" });
  }

  var payload;
  try {
    payload = JSON.parse(raw);
  } catch (err) {
    return jsonOut_({ ok: false, error: "JSON 解析失敗：" + String(err) });
  }

  var suppliedToken = cleanLine_(payload.token || "");
  if (suppliedToken !== expectedToken) {
    return jsonOut_({ ok: false, error: "通關密碼 (token) 錯誤。" });
  }

  var action = cleanLine_(payload.action || "sync").toLowerCase();
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) {
    return jsonOut_({ ok: false, error: "試算表目前正由另一個請求寫入中，請稍後再試。" });
  }

  try {
    var ss = SpreadsheetApp.getActiveSpreadsheet();

    if (action === "sync") {
      return handleSyncStatus_(ss, payload);
    }
    if (action === "upsert_vocab") {
      return handleUpsertVocab_(ss, payload);
    }
    if (action === "upsert_grammar") {
      return handleUpsertGrammar_(ss, payload);
    }
    if (action === "log_quiz") {
      return handleLogQuiz_(ss, payload);
    }

    return jsonOut_({ ok: false, error: "不支援的 POST action：" + action });
  } catch (err) {
    return jsonOut_({ ok: false, error: "伺服器寫入失敗：" + String(err) });
  } finally {
    lock.releaseLock();
  }
}

function handleSyncStatus_(ss, payload) {
  var sheet = ss.getSheetByName(VOCAB_SHEET);
  if (!sheet) return jsonOut_({ ok: false, error: "找不到工作表：" + VOCAB_SHEET });

  var changes = Array.isArray(payload.changes) ? payload.changes : [];
  if (changes.length === 0) {
    var snap0 = getAllSnapshot_(ss);
    return jsonOut_(Object.assign({
      ok: true,
      action: "sync",
      updated: [],
      alreadySynced: [],
      conflicts: [],
      unmatched: [],
      invalid: [],
      serverTime: new Date().toISOString()
    }, snap0.meta));
  }

  var globalForce = Boolean(payload.force);
  var vData = readSheetValues_(sheet);
  var m = vData.map;
  var statusIdx = m["熟悉度"];
  var wordIdx = m["單字"];
  var posIdx = m["詞性"];
  if (statusIdx == null || wordIdx == null) {
    return jsonOut_({ ok: false, error: "Vocabulary 缺少必要欄位：熟悉度 / 單字" });
  }

  var keyToRows = {};
  var wordToRows = {};
  for (var i = 0; i < vData.rows.length; i++) {
    var w = valAt_(vData.rows[i], wordIdx, false).toLowerCase();
    if (!w) continue;
    var p = primaryPos_(valAt_(vData.rows[i], posIdx, false));
    var k = w + "||" + p;
    if (!keyToRows[k]) keyToRows[k] = [];
    keyToRows[k].push(i);
    if (!wordToRows[w]) wordToRows[w] = [];
    wordToRows[w].push(i);
  }

  var updated = [];
  var alreadySynced = [];
  var conflicts = [];
  var unmatched = [];
  var invalid = [];

  for (var j = 0; j < changes.length; j++) {
    var ch = changes[j];
    if (!ch || typeof ch !== "object") {
      invalid.push({ index: j, reason: "項目格式錯誤" });
      continue;
    }

    var word = cleanLine_(ch.word || "");
    var pos = cleanLine_(ch.pos || "");
    var newSt = cleanLine_(ch.newStatus || ch.status || "");
    var oldSt = cleanLine_(ch.oldStatus || ch.baseStatus || "");
    var key = cleanLine_(ch.key || "").toLowerCase();
    var itemForce = globalForce || Boolean(ch.force);

    if (VALID_STATUSES.indexOf(newSt) === -1) {
      invalid.push({ key: key, word: word, pos: pos, newStatus: newSt });
      continue;
    }

    if (!key && word) {
      key = makeVocabKey_(word, pos);
    }

    var matched = keyToRows[key] || [];
    if (matched.length === 0 && word && !primaryPos_(pos)) {
      var cand = wordToRows[word.toLowerCase()] || [];
      if (cand.length === 1) matched = cand;
    }

    if (matched.length === 0) {
      unmatched.push({ key: key, word: word, pos: pos });
      continue;
    }

    for (var mi = 0; mi < matched.length; mi++) {
      var r = matched[mi];
      var curSt = valAt_(vData.rows[r], statusIdx, false);
      var rowWord = valAt_(vData.rows[r], wordIdx, false);
      var rowPos = valAt_(vData.rows[r], posIdx, false);

      if (curSt === newSt) {
        alreadySynced.push({ key: key, word: rowWord, pos: rowPos, status: newSt });
        continue;
      }

      if (oldSt && curSt && curSt !== oldSt && !itemForce) {
        conflicts.push({
          key: key,
          word: rowWord,
          pos: rowPos,
          sheetStatus: curSt,
          expectedOld: oldSt,
          wantedNew: newSt
        });
        continue;
      }

      sheet.getRange(r + 2, statusIdx + 1).setValue(newSt);
      vData.rows[r][statusIdx] = newSt;
      updated.push({ key: key, word: rowWord, pos: rowPos, from: curSt, to: newSt });
    }
  }

  SpreadsheetApp.flush();
  var snapAfter = getAllSnapshot_(ss);
  return jsonOut_(Object.assign({
    ok: true,
    action: "sync",
    updated: updated,
    alreadySynced: alreadySynced,
    conflicts: conflicts,
    unmatched: unmatched,
    invalid: invalid,
    serverTime: new Date().toISOString()
  }, snapAfter.meta));
}

function handleUpsertVocab_(ss, payload) {
  var sheet = ss.getSheetByName(VOCAB_SHEET);
  if (!sheet) return jsonOut_({ ok: false, error: "找不到工作表：" + VOCAB_SHEET });

  var item = payload.item || {};
  var mode = cleanLine_(payload.mode || "create").toLowerCase();
  var word = cleanLine_(item.word || "");
  var pos = cleanLine_(item.pos || "");
  var zh = cleanMultiline_(item.zh || "");
  var status = cleanLine_(item.status || "🔴 不熟");
  if (VALID_STATUSES.indexOf(status) === -1) status = "🔴 不熟";

  if (!word) return jsonOut_({ ok: false, error: "單字為必填欄位。" });
  if (!zh) return jsonOut_({ ok: false, error: "中文解釋為必填欄位。" });

  var category = cleanLine_(item.category || "");
  var ipa = cleanLine_(item.ipa || "");
  var ex = cleanMultiline_(item.ex || "");
  var exzh = cleanMultiline_(item.exzh || "");
  var batch = cleanLine_(item.batch || "") || "WEB-手動新增";

  var vData = readSheetValues_(sheet);
  var m = vData.map;
  var reqCols = ["熟悉度", "單字", "詞性", "中文解釋"];
  for (var rc = 0; rc < reqCols.length; rc++) {
    if (m[reqCols[rc]] == null) {
      return jsonOut_({ ok: false, error: "Vocabulary 缺少欄位：" + reqCols[rc] });
    }
  }

  var newKey = makeVocabKey_(word, pos);
  var originalKey = cleanLine_(payload.originalKey || "").toLowerCase();
  var force = Boolean(payload.force);

  // 建立索引檢查重複或定位編輯目標
  var keyMap = {};
  for (var i = 0; i < vData.rows.length; i++) {
    var rw = valAt_(vData.rows[i], m["單字"], false);
    if (!rw) continue;
    var rp = valAt_(vData.rows[i], m["詞性"], false);
    var rk = makeVocabKey_(rw, rp);
    if (keyMap[rk] == null) keyMap[rk] = i;
  }

  var targetIdx = -1;
  if (mode === "update") {
    if (originalKey && keyMap[originalKey] != null) {
      targetIdx = keyMap[originalKey];
    } else if (keyMap[newKey] != null) {
      targetIdx = keyMap[newKey];
    } else {
      return jsonOut_({
        ok: false,
        notFound: true,
        error: "找不到要編輯的單字列（" + (originalKey || newKey) + "），可能已在試算表內被改名或刪除。"
      });
    }
    if (keyMap[newKey] != null && keyMap[newKey] !== targetIdx && !force) {
      var colRow = vData.rows[keyMap[newKey]];
      return jsonOut_({
        ok: false,
        duplicate: true,
        error: "修改後的「單字＋詞性」（" + word + " " + pos + "）已存在於其他列。",
        existing: {
          key: newKey,
          word: valAt_(colRow, m["單字"], false),
          pos: valAt_(colRow, m["詞性"], false),
          zh: valAt_(colRow, m["中文解釋"], true)
        }
      });
    }
  } else {
    // create
    if (keyMap[newKey] != null && !force) {
      var exRow = vData.rows[keyMap[newKey]];
      return jsonOut_({
        ok: false,
        duplicate: true,
        error: "單字「" + word + " (" + (pos || "未填詞性") + ")」已存在於試算表，請改用編輯功能。",
        existing: {
          key: newKey,
          status: valAt_(exRow, m["熟悉度"], false),
          category: valAt_(exRow, m["主題分類"], false),
          word: valAt_(exRow, m["單字"], false),
          pos: valAt_(exRow, m["詞性"], false),
          ipa: valAt_(exRow, m["US音標"], false),
          zh: valAt_(exRow, m["中文解釋"], true),
          ex: valAt_(exRow, m["例句"], true),
          exzh: valAt_(exRow, m["例句翻譯"], true),
          batch: valAt_(exRow, m["來源批次"], false)
        }
      });
    }
    if (keyMap[newKey] != null && force) {
      targetIdx = keyMap[newKey];
      mode = "update";
    }
  }

  var rowNum;
  var lastCol = Math.max(sheet.getLastColumn(), 9);
  var writeRow;
  if (targetIdx >= 0) {
    rowNum = targetIdx + 2;
    writeRow = sheet.getRange(rowNum, 1, 1, lastCol).getValues()[0];
  } else {
    rowNum = sheet.getLastRow() + 1;
    writeRow = new Array(lastCol).fill("");
  }

  function setCol(name, val) {
    if (m[name] != null) writeRow[m[name]] = val;
  }
  setCol("熟悉度", status);
  setCol("主題分類", category);
  setCol("單字", word);
  setCol("詞性", pos);
  setCol("US音標", ipa);
  setCol("中文解釋", zh);
  setCol("例句", ex);
  setCol("例句翻譯", exzh);
  setCol("來源批次", batch);

  sheet.getRange(rowNum, 1, 1, lastCol).setValues([writeRow]);
  if (targetIdx < 0) {
    ensureVocabDropdown_(sheet, rowNum, m["熟悉度"]);
  }
  SpreadsheetApp.flush();

  var savedItem = {
    key: newKey,
    rowNum: rowNum,
    status: status,
    category: category,
    word: word,
    pos: pos,
    posKey: primaryPos_(pos),
    ipa: ipa,
    zh: zh,
    ex: ex,
    exzh: exzh,
    batch: batch
  };
  var snapAfter = getAllSnapshot_(ss);
  return jsonOut_(Object.assign({
    ok: true,
    action: "upsert_vocab",
    mode: mode,
    key: newKey,
    originalKey: originalKey || newKey,
    rowNum: rowNum,
    item: savedItem,
    serverTime: new Date().toISOString()
  }, snapAfter.meta));
}

function handleUpsertGrammar_(ss, payload) {
  var sheet = ss.getSheetByName(GRAMMAR_SHEET);
  if (!sheet) return jsonOut_({ ok: false, error: "找不到工作表：" + GRAMMAR_SHEET });

  ensureRuleIdColumn_(sheet);
  var gData = readSheetValues_(sheet);
  var m = gData.map;

  var item = payload.item || {};
  var mode = cleanLine_(payload.mode || "create").toLowerCase();
  var unit = cleanLine_(item.unit || "");
  var topic = cleanLine_(item.topic || "");
  var rule = cleanMultiline_(item.rule || "");
  var pattern = cleanMultiline_(item.pattern || "");
  var trap = cleanMultiline_(item.trap || "");
  var example = cleanMultiline_(item.example || "");
  var requestedId = cleanLine_(payload.id || payload.ruleId || item.id || "");

  if (!unit) return jsonOut_({ ok: false, error: "來源單元為必填欄位。" });
  if (!rule) return jsonOut_({ ok: false, error: "規則／關鍵字為必填欄位。" });

  var idIdx = m["規則ID"];
  var targetIdx = -1;
  var finalId = requestedId;

  if (mode === "update") {
    if (!requestedId) {
      return jsonOut_({ ok: false, error: "編輯文法時缺少規則ID。" });
    }
    for (var i = 0; i < gData.rows.length; i++) {
      if (valAt_(gData.rows[i], idIdx, false).toUpperCase() === requestedId.toUpperCase()) {
        targetIdx = i;
        finalId = valAt_(gData.rows[i], idIdx, false);
        break;
      }
    }
    if (targetIdx < 0) {
      return jsonOut_({
        ok: false,
        notFound: true,
        error: "在試算表中找不到規則ID「" + requestedId + "」。"
      });
    }
  } else {
    // create: 自動配發唯一 規則ID（若使用者沒指定或指定 ID 已重複）
    var idTaken = false;
    if (finalId) {
      for (var k = 0; k < gData.rows.length; k++) {
        if (valAt_(gData.rows[k], idIdx, false).toUpperCase() === finalId.toUpperCase()) {
          idTaken = true;
          break;
        }
      }
    }
    if (!finalId || idTaken) {
      finalId = generateNextRuleId_(gData.rows, idIdx, unit);
    }
  }

  var rowNum;
  var lastCol = Math.max(sheet.getLastColumn(), 7);
  var writeRow;
  if (targetIdx >= 0) {
    rowNum = targetIdx + 2;
    writeRow = sheet.getRange(rowNum, 1, 1, lastCol).getValues()[0];
  } else {
    rowNum = sheet.getLastRow() + 1;
    writeRow = new Array(lastCol).fill("");
  }

  function setCol(name, val) {
    if (m[name] != null) writeRow[m[name]] = val;
  }
  setCol("來源單元", unit);
  setCol("文法主題", topic);
  setCol("規則／關鍵字", rule);
  setCol("核心句型／對應時態", pattern);
  setCol("考點備註與陷阱提醒", trap);
  setCol("多益範例與解析", example);
  setCol("規則ID", finalId);

  sheet.getRange(rowNum, 1, 1, lastCol).setValues([writeRow]);
  SpreadsheetApp.flush();

  var savedItem = {
    id: finalId,
    rowNum: rowNum,
    unit: unit,
    topic: topic,
    rule: rule,
    pattern: pattern,
    trap: trap,
    example: example
  };
  var snapAfter = getAllSnapshot_(ss);
  return jsonOut_(Object.assign({
    ok: true,
    action: "upsert_grammar",
    mode: mode,
    id: finalId,
    rowNum: rowNum,
    item: savedItem,
    serverTime: new Date().toISOString()
  }, snapAfter.meta));
}

function handleLogQuiz_(ss, payload) {
  var sheet = ss.getSheetByName(QUIZ_SHEET);
  if (!sheet) {
    return jsonOut_({ ok: true, action: "log_quiz", skipped: true, reason: "尚未建立 Quiz 分頁" });
  }
  var logs = Array.isArray(payload.logs) ? payload.logs : [];
  var qData = readSheetValues_(sheet);
  var m = qData.map;
  var idIdx = m["題目ID"];
  var wrongIdx = m["錯誤次數"];
  var lastIdx = m["上次作答"];
  if (idIdx == null) return jsonOut_({ ok: false, error: "Quiz 分頁缺少「題目ID」欄位。" });

  var idToRow = {};
  for (var i = 0; i < qData.rows.length; i++) {
    var qid = valAt_(qData.rows[i], idIdx, false);
    if (qid) idToRow[qid] = i;
  }

  var updatedCount = 0;
  for (var j = 0; j < logs.length; j++) {
    var lg = logs[j];
    if (!lg || !lg.id || idToRow[lg.id] == null) continue;
    var r = idToRow[lg.id];
    if (wrongIdx != null && lg.isCorrect === false) {
      var prev = Number(valAt_(qData.rows[r], wrongIdx, false) || 0) || 0;
      sheet.getRange(r + 2, wrongIdx + 1).setValue(prev + 1);
      qData.rows[r][wrongIdx] = prev + 1;
    }
    if (lastIdx != null) {
      sheet.getRange(r + 2, lastIdx + 1).setValue(lg.at || new Date().toISOString());
    }
    updatedCount++;
  }
  SpreadsheetApp.flush();
  return jsonOut_({ ok: true, action: "log_quiz", updatedCount: updatedCount, serverTime: new Date().toISOString() });
}
