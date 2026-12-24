/*
 * Replace PDF
 *
 * Right-click a paper → Add PDF (it has none) or Replace PDF (it has one). Both
 * open a file picker in Downloads.
 *
 * Replace PDF. Problem: to swap a paper's PDF (the wrong file came in when it was
 * added, say) the usual move is to delete it and add it again, or delete the PDF
 * and attach another. ZotMoov then deletes Papers/<citekey>.pdf and gives the new
 * file the same name. iCloud for Windows sees "file deleted, unrelated file
 * created at the same path" and can end up showing it on the PC as
 * <citekey> (1).pdf.
 *
 * Fix: the new PDF's bytes are written into the existing file: same file, same
 * name, same Zotero attachment. iCloud syncs an ordinary edit; the note, tags and
 * PDF link don't change. The old PDF is copied to <Zotero data directory>/
 * replaced-pdfs/ first so a failed write can be rolled back; once the new one has
 * verified, that copy is deleted. There's no undo.
 *
 * Add PDF attaches the picked file the way Zotero's own Add Attachment → File
 * does (same import and renaming), then has ZotMoov move it into place at once,
 * with ZotMoov's own settings, instead of after ZotMoov's 5-second wait.
 *
 * Either way, like ZotMoov's own Attach New File, the picked file is removed from
 * Downloads once Zotero's copy has verified byte for byte. A file picked from
 * anywhere else is left where it is.
 *
 * On macOS, the PDF's Date Created and Date Added (Finder columns) follow the date
 * the paper was added to Zotero, so a folder sorted by either keeps Zotero's order.
 * iCloud carries the creation date to Windows, where Explorer's Date created column
 * has the same order. But changing the creation date of a file iCloud has already
 * synced makes iCloud for Windows show it as "<name> (1).pdf", so it's only ever set
 * on a new PDF while it's still in Zotero's storage: ZotMoov's move into its folder
 * keeps it. That move resets Date Added, so Add PDF sets Date Added after it.
 * Replace PDF writes in place, which keeps both dates; it only corrects Date Added.
 *
 * Highlights stay on the attachment. They're stored as page positions, so on a
 * re-laid-out version they'd sit over the wrong text, so Replace PDF asks first
 * (saying how many) only when there are some; otherwise it replaces at once.
 *
 * It also hides Better BibTeX's submenu in the item context menu, to keep that
 * menu short. Better BibTeX's Tools and File menus are unaffected. On macOS that
 * menu is a native menu, which ignores CSS, so the item is hidden the way Zotero's
 * own menu API hides items: by setting `hidden` on it whenever it's added.
 */

var { FilePicker } = ChromeUtils.importESModule("chrome://zotero/content/modules/filePicker.mjs");

var menuID = null;
const FTL = "replace-pdf.ftl";
const TITLE = "Replace PDF";
const HIDDEN_MENUS = '.zotero-custom-menu-item[data-l10n-id="better-bibtex"]';
var menuWatchers = new Map();   // window → { popup, observer, onShowing }

function log(msg) {
  Zotero.debug("ReplacePDF: " + msg);
}

// The PDF to replace for the selection: a PDF attachment itself, or a paper's
// earliest-added PDF (the same one the pipeline links from the note).
function pdfFor(items) {
  if (!items || items.length !== 1) return null;
  let item = items[0];
  if (item.isPDFAttachment && item.isPDFAttachment()) return item.deleted ? null : item;
  if (!item.isRegularItem()) return null;
  let pdfs = Zotero.Items.get(item.getAttachments())
    .filter(a => a.isPDFAttachment() && !a.deleted)
    .sort((a, b) => (a.dateAdded + a.key).localeCompare(b.dateAdded + b.key));
  return pdfs[0] || null;
}

// The paper to add a PDF to: a single paper that has none.
function paperWithoutPDF(items) {
  if (!items || items.length !== 1) return null;
  let item = items[0];
  return item.isRegularItem() && !pdfFor(items) ? item : null;
}

function nameOf(item) {
  return item.getField("citationKey") || item.getDisplayTitle();
}

function sameBytes(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function isPDF(bytes) {
  return String.fromCharCode(...bytes.subarray(0, 5)) === "%PDF-";
}

function mb(bytes) {
  return (bytes.length / 1e6).toFixed(1) + " MB";
}

function downloadsDir() {
  try {
    return Services.dirsvc.get("DfltDwnld", Ci.nsIFile).path;
  }
  catch (e) {
    return PathUtils.join(Services.dirsvc.get("Home", Ci.nsIFile).path, "Downloads");
  }
}

function isInside(path, dir) {
  let p = PathUtils.normalize(path), d = PathUtils.normalize(dir);
  if (Zotero.isWin) {
    p = p.toLowerCase();
    d = d.toLowerCase();
  }
  return p.startsWith(d + (Zotero.isWin ? "\\" : "/"));
}

// Remove a picked file from Downloads once Zotero has a verified copy of it, as
// ZotMoov's Attach New File does. Only inside Downloads, and only if the file is
// still exactly what was copied.
async function removeIfDownloaded(path, bytes) {
  if (!isInside(path, downloadsDir())) return false;
  try {
    if (!sameBytes(await IOUtils.read(path), bytes)) return false;
    await IOUtils.remove(path);
    log(`removed ${path} from Downloads`);
    return true;
  }
  catch (e) {
    Zotero.logError(e);
    return false;
  }
}

// Write into the existing file without replacing it: open it write-only and
// truncated, with no create flag. Never a delete, a rename or a new file, which is
// what keeps iCloud treating this as an edit of the same file.
function writeInPlace(path, bytes) {
  let file = Zotero.File.pathToFile(path);
  let stream = Cc["@mozilla.org/network/file-output-stream;1"].createInstance(Ci.nsIFileOutputStream);
  stream.init(file, 0x02 | 0x20, -1, 0);    // PR_WRONLY | PR_TRUNCATE
  try {
    let out = Cc["@mozilla.org/binaryoutputstream;1"].createInstance(Ci.nsIBinaryOutputStream);
    out.setOutputStream(stream);
    out.writeByteArray(bytes);
    out.flush();
  }
  finally {
    stream.close();
  }
}

// When a paper was added to Zotero (a standalone PDF: when it was).
function paperAdded(att) {
  return Zotero.Date.sqlToDate((att.parentItem || att).dateAdded, true);
}

// Set a file's Date Created and/or Date Added (attrs) on macOS. Date Added is the
// time the file entered its folder, which no file API exposes, so call setattrlist(2).
const ATTR_BIT_MAP_COUNT = 5;
const ATTR_CMN_CRTIME = 0x00000200;
const ATTR_CMN_ADDEDTIME = 0x10000000;
function setFileDates(path, date, attrs) {
  if (!Zotero.isMac) return;
  let { ctypes } = ChromeUtils.importESModule("resource://gre/modules/ctypes.sys.mjs");
  let libc = ctypes.open("libSystem.B.dylib");
  try {
    let attrlist = ctypes.StructType("attrlist", [
      { bitmapcount: ctypes.unsigned_short }, { reserved: ctypes.uint16_t },
      { commonattr: ctypes.uint32_t }, { volattr: ctypes.uint32_t }, { dirattr: ctypes.uint32_t },
      { fileattr: ctypes.uint32_t }, { forkattr: ctypes.uint32_t },
    ]);
    let timespec = ctypes.StructType("timespec", [{ tv_sec: ctypes.long }, { tv_nsec: ctypes.long }]);
    let setattrlist = libc.declare("setattrlist", ctypes.default_abi, ctypes.int,
      ctypes.char.ptr, attrlist.ptr, ctypes.voidptr_t, ctypes.size_t, ctypes.unsigned_int);
    let list = new attrlist(ATTR_BIT_MAP_COUNT, 0, attrs, 0, 0, 0, 0);
    let sec = Math.floor(date.getTime() / 1000);
    // One value per attribute, in bit order (created, then added); all the same.
    let names = [[ATTR_CMN_CRTIME, "Date Created"], [ATTR_CMN_ADDEDTIME, "Date Added"]]
      .filter(([bit]) => attrs & bit).map(([, n]) => n);
    let Times = ctypes.ArrayType(timespec, names.length);
    let times = new Times(names.map(() => new timespec(sec, 0)));
    if (setattrlist(path, list.address(), times.address(), Times.size, 0) !== 0) {
      throw new Error(`setattrlist failed for ${path} (errno ${ctypes.errno})`);
    }
    log(`${names.join(" and ")} of ${PathUtils.filename(path)} set to ${date.toISOString()}`);
  }
  finally {
    libc.close();
  }
}

// Have ZotMoov move a new attachment into its folder now, with its own settings,
// rather than after its auto_process_delay (5 s by default, restarted by every item
// change). ZotMoov's move makes a new linked attachment and erases this one; its
// timed pass then skips the new one, since it skips linked files. The moved
// attachment, or null (no ZotMoov, auto-move off or set to copy, or the move failed:
// the timed pass then still moves it).
async function moveWithZotMoov(att) {
  let zm = Zotero.ZotMoov;
  let dst = Zotero.Prefs.get("extensions.zotmoov.dst_dir", true);
  if (!zm || !dst || !Zotero.Prefs.get("extensions.zotmoov.enable_automove", true)
      || Zotero.Prefs.get("extensions.zotmoov.file_behavior", true) != "move") {
    return null;
  }
  try {
    let prefs = zm.getBasePrefs();
    prefs.ignore_linked = true;     // as its timed pass does
    let [moved] = await zm.move([att], dst, prefs);
    return moved || null;
  }
  catch (e) {
    Zotero.logError(e);
    return null;
  }
}

// The paper's PDF once it's in ZotMoov's folder: the attachment that replaced att.
async function movedPDF(parent, dst) {
  for (let a of Zotero.Items.get(parent.getAttachments())) {
    if (a.deleted || !a.isPDFAttachment()) continue;
    let path = await a.getFilePathAsync();
    if (path && isInside(path, dst)) return a;
  }
  return null;
}

// A new PDF's dates, and its move. Date Created is set first, while the file is
// still in Zotero's storage (ZotMoov's move keeps it); if it's already in the synced
// folder, it's left alone. Then ZotMoov moves it, which resets Date Added, so Date
// Added is set on the moved file. If ZotMoov's timed pass does the move instead,
// wait for it (up to a minute). Without ZotMoov, set both at once.
async function moveAndMatchDates(att) {
  let dst = Zotero.Prefs.get("extensions.zotmoov.dst_dir", true);
  let date = paperAdded(att);
  let parent = att.parentItem;
  let path = await att.getFilePathAsync();
  if (path && !(dst && isInside(path, dst))) {
    try {
      setFileDates(path, date, ATTR_CMN_CRTIME | ATTR_CMN_ADDEDTIME);
    }
    catch (e) {
      Zotero.logError(e);
    }
  }
  if (!dst) return;
  let moved = await moveWithZotMoov(att);
  if (moved) log(`moved ${PathUtils.filename(await moved.getFilePathAsync() || "")} into ${dst}`);
  for (let i = 0; i < 60 && !moved; i++) {
    await Zotero.Promise.delay(1000);
    moved = await movedPDF(parent, dst);
  }
  path = moved && await moved.getFilePathAsync();
  if (path) setFileDates(path, date, ATTR_CMN_ADDEDTIME);
}

function alert(win, msg) {
  Services.prompt.alert(win, TITLE, msg);
}

// Ask for a PDF, starting in Downloads. The chosen path, or null if cancelled.
async function pickPDF(win, title) {
  let fp = new FilePicker();
  fp.init(win, title, fp.modeOpen);
  fp.appendFilter("PDF", "*.pdf");
  let dl = downloadsDir();
  if (await IOUtils.exists(dl)) fp.displayDirectory = dl;
  if (await fp.show() !== fp.returnOK) return null;
  return typeof fp.file === "string" ? fp.file : fp.file.path;
}

// Redraw the item pane's preview of a PDF whose file just changed. Zotero's preview
// skips an item it has already drawn, so discard it first, then render again. A
// preview still "loading" is either about to read the new file or was put away while
// out of view, and Zotero draws that one afresh when it's next shown.
async function refreshPreviews(att) {
  for (let win of Zotero.getMainWindows()) {
    for (let preview of win.document.querySelectorAll("attachment-preview")) {
      if (preview.item?.id !== att.id || preview.dataset.previewStatus === "loading") continue;
      await preview.discard();
      await preview.render();     // the current selection, if it changed meanwhile
    }
  }
}

async function addPDF(items, win) {
  let parent = paperWithoutPDF(items);
  if (!parent) return;
  let name = nameOf(parent);

  let path = await pickPDF(win, `Choose the PDF for ${name}`);
  if (!path) return;
  let bytes = await IOUtils.read(path);
  if (!isPDF(bytes)) {
    alert(win, `${PathUtils.filename(path)} isn't a PDF. Nothing changed.`);
    return;
  }

  // Zotero's own Add Attachment → File, with the file already chosen: same import,
  // same renaming. Then ZotMoov moves it into place straight away.
  let added = await Zotero.getActiveZoteroPane().addAttachmentFromDialog(false, parent.id, [path]);
  let att = added && added[0];
  if (!att) return;
  let copy = await att.getFilePathAsync();
  if (copy && sameBytes(await IOUtils.read(copy), bytes)) {
    await removeIfDownloaded(path, bytes);
  }
  log(`${name}: added ${PathUtils.filename(path)}`);
  moveAndMatchDates(att).catch(e => Zotero.logError(e));
}

async function replacePDF(items, win) {
  let att = pdfFor(items);
  if (!att) return;
  let parent = att.parentItem;
  let name = (parent && parent.getField("citationKey")) || att.attachmentFilename;

  let path = await att.getFilePathAsync();
  if (!path) {
    alert(win, `${name}'s PDF file can't be found on this computer, so there's nothing to replace.`);
    return;
  }

  let newPath = await pickPDF(win, `Choose the new PDF for ${name}`);
  if (!newPath) return;

  if (PathUtils.normalize(newPath) === PathUtils.normalize(path)) {
    alert(win, `That file is already ${name}'s PDF.`);
    return;
  }
  let newBytes = await IOUtils.read(newPath);
  if (!isPDF(newBytes)) {
    alert(win, `${PathUtils.filename(newPath)} isn't a PDF. Nothing changed.`);
    return;
  }
  let oldBytes = await IOUtils.read(path);
  if (sameBytes(oldBytes, newBytes)) {
    alert(win, `${PathUtils.filename(newPath)} is identical to ${name}'s current PDF. Nothing changed.`);
    return;
  }

  // Ask first only when the PDF has highlights, which could end up misplaced.
  let n = att.getAnnotations().length;
  if (n) {
    let msg = `Replace ${name}'s PDF?\n\n`
      + `${PathUtils.filename(path)} (${mb(oldBytes)})  ←  ${PathUtils.filename(newPath)} (${mb(newBytes)})\n\n`
      + `${n} highlight${n === 1 ? "" : "s"} / annotation${n === 1 ? "" : "s"} stay on this PDF `
      + "at the same page positions. If the new version is laid out differently they'll sit over "
      + "the wrong text. Their text and comments in your note are unaffected.\n\n"
      + "The old PDF is deleted, so there's no undo.";
    if (!Services.prompt.confirm(win, TITLE, msg)) return;
  }

  // An open reader keeps showing the old file; close it now, reopen it after.
  let open = (Zotero.Reader._readers || []).filter(r => r.itemID === att.id);
  for (let r of open) r.close();

  // A copy of the old PDF, kept only until the new one has verified.
  let dir = PathUtils.join(Zotero.DataDirectory.dir, "replaced-pdfs");
  await IOUtils.makeDirectory(dir, { ignoreExisting: true });
  let stamp = new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
  let backup = PathUtils.join(dir, `${name.replace(/[^\w.-]+/g, "_")}-${stamp}.pdf`);
  await IOUtils.write(backup, oldBytes, { mode: "create" });
  if (!sameBytes(await IOUtils.read(backup), oldBytes)) {
    alert(win, "The backup of the old PDF didn't verify. Nothing changed.");
    return;
  }

  writeInPlace(path, newBytes);
  if (!sameBytes(await IOUtils.read(path), newBytes)) {
    writeInPlace(path, oldBytes);
    alert(win, "The new PDF didn't verify, so the old one was put back.\n\n"
      + `A copy of the old PDF is also at:\n${backup}`);
    return;
  }
  log(`${name}: replaced ${path}`);
  refreshPreviews(att).catch(e => Zotero.logError(e));

  // Writing in place keeps the file's Date Created and Date Added. Correct Date
  // Added if it was wrong before, but never Date Created: changing it on a synced
  // file makes iCloud for Windows show the file as "<name> (1).pdf".
  try {
    setFileDates(path, paperAdded(att), ATTR_CMN_ADDEDTIME);
  }
  catch (e) {
    Zotero.logError(e);
  }
  try {
    await IOUtils.remove(backup);
  }
  catch (e) {
    Zotero.logError(e);
  }
  await removeIfDownloaded(newPath, newBytes);

  try {
    await Zotero.Fulltext.indexItems([att.id], { complete: true });   // search sees the new text
  }
  catch (e) {
    Zotero.logError(e);
  }
  if (open.length) await Zotero.Reader.open(att.id);
}

function install() {}
function uninstall() {}

function hideMenus(popup) {
  for (let el of popup.querySelectorAll(HIDDEN_MENUS)) {
    if (!el.hidden) el.hidden = true;
  }
}

// Zotero adds plugin menu items after the menu starts opening (and reuses them
// next time), so hide them both when the menu opens and whenever items are added.
function watchItemMenu(window) {
  let popup = window.document.getElementById("zotero-itemmenu");
  if (!popup || menuWatchers.has(window)) return;
  let onShowing = () => hideMenus(popup);
  let observer = new window.MutationObserver(() => hideMenus(popup));
  observer.observe(popup, { childList: true, subtree: true });
  popup.addEventListener("popupshowing", onShowing);
  menuWatchers.set(window, { popup, observer, onShowing });
  hideMenus(popup);
}

function unwatchItemMenu(window) {
  let w = menuWatchers.get(window);
  if (!w) return;
  w.observer.disconnect();
  w.popup.removeEventListener("popupshowing", w.onShowing);
  for (let el of w.popup.querySelectorAll(HIDDEN_MENUS)) el.hidden = false;
  menuWatchers.delete(window);
}

function onMainWindowLoad({ window }) {
  window.MozXULElement.insertFTLIfNeeded(FTL);
  try {
    watchItemMenu(window);
  }
  catch (e) {
    Zotero.logError(e);
  }
}

function onMainWindowUnload({ window }) {
  window.document.querySelector(`link[href="${FTL}"]`)?.remove();
  unwatchItemMenu(window);
}

function run(action, context, what, hint = "") {
  let win = context.menuElem?.ownerGlobal || Zotero.getMainWindow();
  action(context.items, win).catch((e) => {
    Zotero.logError(e);
    alert(win, `${what} failed: ${e}${hint}`);
  });
}

function startup({ id, rootURI }) {
  if (!Zotero.MenuManager) {
    log("Zotero.MenuManager not found; doing nothing");
    return;
  }
  // Icons use context-fill, so Zotero colours them like its own (light, dark, hover).
  menuID = Zotero.MenuManager.registerMenu({
    menuID: "replace-pdf",
    pluginID: id,
    target: "main/library/item",
    menus: [
      {
        menuType: "menuitem",
        l10nID: "add-pdf-menuitem",
        icon: rootURI + "icons/add-pdf.svg",
        onShowing: (event, context) => context.setVisible(!!paperWithoutPDF(context.items)),
        onCommand: (event, context) => run(addPDF, context, "Add PDF"),
      },
      {
        menuType: "menuitem",
        l10nID: "replace-pdf-menuitem",
        icon: rootURI + "icons/replace-pdf.svg",
        onShowing: (event, context) => context.setVisible(!!pdfFor(context.items)),
        onCommand: (event, context) => run(replacePDF, context, "Replace PDF",
          "\n\nIf the PDF was changed, a copy of the old one is in replaced-pdfs in your Zotero data directory."),
      },
    ],
  });
  for (let win of Zotero.getMainWindows()) {
    onMainWindowLoad({ window: win });
  }
  log("active");
}

function shutdown() {
  if (menuID) Zotero.MenuManager.unregisterMenu(menuID);
  menuID = null;
  for (let win of Zotero.getMainWindows()) {
    onMainWindowUnload({ window: win });
  }
}
