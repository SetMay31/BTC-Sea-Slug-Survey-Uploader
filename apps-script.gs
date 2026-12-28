/**
 * Sea Slug SCUBA Survey — Google Sheets sync endpoint.
 *
 * This script is BOUND to the existing master Sea Slug spreadsheet. It appends
 * one row per slug to the single data tab, matching the sheet's column headers,
 * and assigns each slug a unique "Nudi no." server-side (current max + 1) so
 * concurrent surveyors never collide.
 *
 * It auto-detects the header row by scanning the top few rows for the
 * "Nudi no." column, so it keeps working whether the headers are on row 1 or
 * pushed down (e.g. under a merged "Survey Metadata / Slug Observation" band).
 *
 * SETUP
 *  1. Open the master Sea Slug Google Sheet.
 *  2. Extensions → Apps Script. Replace the default code with this whole file.
 *  3. If your data tab is NOT the first sheet, set TAB_NAME below to its exact
 *     name. Leave it as "" to use the first sheet in the workbook.
 *  4. Deploy → Manage deployments → edit → New version → Deploy (keeps URL).
 *
 * GET returns { ok: true, maxNudi: <number> } so the app can show provisional
 * Nudi numbers before submitting.
 */

// The target spreadsheet. Leave "" to write to the spreadsheet this script is
// BOUND to (the recommended setup: create this script from inside the live
// data-entry sheet via Extensions → Apps Script, owned by a current team
// member). Set an ID only to write to a different workbook than the host.
const SPREADSHEET_ID = "";

// Leave "" to target the first sheet in the workbook; otherwise the exact tab name.
const TAB_NAME = "";

// The column that holds the unique, auto-incrementing slug number. Also used
// as the anchor to locate the header row.
const NUDI_HEADER = "Nudi no.";

// How many top rows to scan when locating the header row (handles band rows).
const HEADER_SCAN_ROWS = 8;

// Shared secret token — must match SYNC_SECRET in app.js.
const SYNC_SECRET = "5b9d2e7a-1c84-4f60-9a3e-7d2f6b0c8e91-slug1";

function doPost(e) {
  // Serialise concurrent submissions so two devices can't read the same max
  // Nudi no. and assign duplicates.
  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(30000);
  } catch (lockErr) {
    return jsonResponse({ ok: false, error: "Server busy, try again" });
  }
  try {
    const body = JSON.parse(e.postData.contents);
    if (!body || body.secret !== SYNC_SECRET) {
      return jsonResponse({ ok: false, error: "Unauthorized" });
    }
    if (!body.rows || !body.rows.length) {
      return jsonResponse({ ok: false, error: "No rows in payload" });
    }

    const sheet = getTargetSheet();
    if (!sheet) return jsonResponse({ ok: false, error: "Data tab not found" });

    const hdr = findHeaderRow(sheet);
    if (!hdr) return jsonResponse({ ok: false, error: "Header row with 'Nudi no.' not found" });
    const headers = hdr.headers;
    const nudiCol = headers.indexOf(NUDI_HEADER); // always >= 0 here

    var nextNudi = currentMaxNudi(sheet, nudiCol, hdr.rowIndex) + 1;

    var newRows = body.rows.map(function (rowObj) {
      return headers.map(function (h) {
        if (h === NUDI_HEADER) {
          // Only auto-assign when the app left it blank (a real slug row).
          // "No slugs spotted" rows send "NA" and keep it.
          var incoming = rowObj[h];
          if (incoming === "" || incoming === undefined || incoming === null) {
            return nextNudi++;
          }
          return incoming;
        }
        var v = rowObj[h];
        return (v === undefined || v === null) ? "" : v;
      });
    });

    // Write at the first empty DATA row — i.e. after the last row that has an
    // actual survey in it. We anchor on the "Surveyor" column rather than
    // sheet.getLastRow(), because a checkbox applied down a whole column (e.g.
    // "Photo Uploaded?") fills every cell with FALSE and would otherwise push
    // getLastRow() far below the real data, leaving a gap.
    var anchorCol = headers.indexOf("Surveyor");
    if (anchorCol < 0) anchorCol = nudiCol;
    var startRow = lastDataRow(sheet, hdr.rowIndex, anchorCol + 1) + 1;
    sheet.getRange(startRow, 1, newRows.length, headers.length).setValues(newRows);

    return jsonResponse({ ok: true, written: newRows.length, maxNudi: nextNudi - 1 });
  } catch (err) {
    return jsonResponse({ ok: false, error: err && err.message ? err.message : String(err) });
  } finally {
    lock.releaseLock();
  }
}

function doGet() {
  try {
    const sheet = getTargetSheet();
    if (!sheet) return jsonResponse({ ok: true, maxNudi: null });
    const hdr = findHeaderRow(sheet);
    if (!hdr) return jsonResponse({ ok: true, maxNudi: null });
    const nudiCol = hdr.headers.indexOf(NUDI_HEADER);
    return jsonResponse({ ok: true, service: "Sea Slug Survey sync", maxNudi: currentMaxNudi(sheet, nudiCol, hdr.rowIndex) });
  } catch (err) {
    return jsonResponse({ ok: false, error: err && err.message ? err.message : String(err) });
  }
}

/**
 * Return the target data sheet. If TAB_NAME is set, use it. Otherwise find the
 * tab whose top rows contain the "Nudi no." header — robust to extra summary /
 * pivot tabs added anywhere in the workbook (tab order no longer matters).
 */
function getTargetSheet() {
  const ss = SPREADSHEET_ID
    ? SpreadsheetApp.openById(SPREADSHEET_ID)
    : SpreadsheetApp.getActiveSpreadsheet();
  if (TAB_NAME) return ss.getSheetByName(TAB_NAME);
  const sheets = ss.getSheets();
  for (var i = 0; i < sheets.length; i++) {
    if (findHeaderRow(sheets[i])) return sheets[i];
  }
  return sheets.length ? sheets[0] : null;
}

/**
 * Locate the header row by scanning the top HEADER_SCAN_ROWS rows for the one
 * containing NUDI_HEADER. Returns { rowIndex (1-based), headers: [trimmed] }
 * or null if not found. This makes the script robust to a merged band row
 * (e.g. "Survey Metadata / Slug Observation") sitting above the real headers.
 */
function findHeaderRow(sheet) {
  const lastRow = sheet.getLastRow();
  if (lastRow < 1) return null;
  const scan = Math.min(HEADER_SCAN_ROWS, lastRow);
  const width = sheet.getLastColumn();
  const top = sheet.getRange(1, 1, scan, width).getValues();
  for (var r = 0; r < scan; r++) {
    var rowVals = top[r].map(function (h) { return String(h).trim(); });
    if (rowVals.indexOf(NUDI_HEADER) >= 0) return { rowIndex: r + 1, headers: rowVals };
  }
  return null;
}

/**
 * Largest numeric value in the Nudi-no. column (0-based nudiCol), scanning the
 * data rows below the header row. Returns 0 if empty. Robust to blanks / "NA".
 */
/**
 * Last row (1-based) that has a value in the anchor column (anchorCol1, 1-based),
 * scanning below the header row. Returns the header row index if there's no
 * data yet. Used to find the true bottom of the survey data, ignoring cells
 * (like whole-column checkboxes) that inflate sheet.getLastRow().
 */
function lastDataRow(sheet, headerRowIndex, anchorCol1) {
  const lastRow = sheet.getLastRow();
  const firstData = headerRowIndex + 1;
  if (lastRow < firstData) return headerRowIndex;
  const vals = sheet.getRange(firstData, anchorCol1, lastRow - firstData + 1, 1).getValues();
  var last = headerRowIndex;
  for (var i = 0; i < vals.length; i++) {
    if (String(vals[i][0]).trim() !== "") last = firstData + i;
  }
  return last;
}

function currentMaxNudi(sheet, nudiCol, headerRowIndex) {
  const lastRow = sheet.getLastRow();
  const firstData = headerRowIndex + 1;
  if (lastRow < firstData) return 0;
  const values = sheet.getRange(firstData, nudiCol + 1, lastRow - firstData + 1, 1).getValues();
  var max = 0;
  for (var i = 0; i < values.length; i++) {
    var n = Number(values[i][0]);
    if (isFinite(n) && n > max) max = n;
  }
  return max;
}

function jsonResponse(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}
