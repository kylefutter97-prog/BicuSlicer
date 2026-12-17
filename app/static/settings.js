// Presets and settings: the three pickers, the settings editor (Simple / Advanced / Expert, like OrcaSlicer),
// the profile manager (edit / create / rename / delete / import / export) and the first-run setup.
import { $, esc, store, apiJson, postJson, presetUrl, download, saveBlob, toast, ask, confirmBox, api } from "./util.js";

export const TYPES = ["machine", "filament", "process"];
// what the page calls each OrcaSlicer preset type ("process" is OrcaSlicer's internal name for print settings)
export const TYPE_LABEL = { machine: "Printer", filament: "Filament", process: "Print settings" };
const MODE_RANK = { simple: 0, advanced: 1, expert: 2, develop: 3 };
const SOURCE_LABEL = { user: "Mine", orca: "OrcaSlicer", system: "System" };

export const S = {
  catalog: null,
  defaults: {},
  mode: store.get("mode") || "simple",
  lists: { machine: [], process: [], filament: [] },
  selected: { machine: null, process: null, filament: null },
  detail: { machine: null, process: null, filament: null },
  edits: { machine: {}, process: {}, filament: {} },   // unsaved changes used for slicing
  bedType: null,                                        // OrcaSlicer's curr_bed_type for this plate
  state: null,
};
let onChange = () => {};

/* ================================================================ values */

export function valueOf(detail, edits, key) {
  if (edits && key in edits) return edits[key];
  if (detail && key in detail.values) return detail.values[key];
  return S.defaults[key];
}

const scalar = (v) => (Array.isArray(v) ? v[0] : v);
function withScalar(old, v) {
  // vector settings (per extruder) get the same value in every slot
  if (Array.isArray(old)) return old.length ? old.map(() => v) : [v];
  return v;
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/* ================================================================ settings editor */

// Never shown in the settings editor: the preset's parent link (managed by save/save as) and the printer
// connection fields (managed in the Printers window).
const NOT_EDITABLE_HERE = new Set(["inherits", "host_type", "print_host", "print_host_webui", "printhost_apikey", "printhost_cafile",
  "printhost_port", "printhost_authorization_type", "printhost_user", "printhost_password", "printhost_ssl_ignore_revoke",
  "flashforge_serial_number", "bbl_use_printhost"]);

// Printer settings that are files uploaded to the server (the 3D view's bed look), with the files they accept.
const BED_FILES = { bed_custom_model: ".stl", bed_custom_texture: ".png,.jpg,.jpeg,.svg" };

class Editor {
  // A settings form for one preset type. get() returns {detail, edits}; set(key, value|undefined) records a change.
  constructor(root, type, get, set, opts = {}) {
    Object.assign(this, { root, type, get, set, opts });
    this.page = 0;
    this.query = "";
    root.classList.add("editor");
    root.addEventListener("input", (e) => this.onInput(e, false));
    root.addEventListener("change", (e) => this.onInput(e, true));
    root.addEventListener("click", (e) => this.onClick(e));
  }

  pages() {
    const lay = S.catalog?.layouts?.[this.type] || [];
    const rank = MODE_RANK[S.mode] ?? 0;
    const q = this.query.toLowerCase();
    const out = [];
    for (const p of lay) {
      // the catalogue's catch-all page holds settings OrcaSlicer shows in no tab (internal or developer-only):
      // only in Expert mode (or a search), under a name that can't be confused with OrcaSlicer's own "Others"
      const unlisted = p.page === "Other" && p.groups.length === 1 && p.groups[0].title === "Other";
      if (unlisted && S.mode !== "expert" && !q) continue;
      const pageName = unlisted ? "Not in OrcaSlicer's tabs" : p.page;
      const groups = [];
      for (const g of p.groups) {
        let keys = g.options;
        if (this.type === "machine") {
          // OrcaSlicer edits the bed's model and texture in its bed-shape dialog; here they sit with the printable area
          keys = keys.filter((k) => !BED_FILES[k]);
          const at = keys.indexOf("printable_area");
          if (at >= 0) keys = [...keys.slice(0, at + 1), ...Object.keys(BED_FILES), ...keys.slice(at + 1)];
        }
        const opts = keys.filter((k) => {
          const o = S.catalog.options[k];
          if (!o || NOT_EDITABLE_HERE.has(k)) return false;
          if (q) return (`${o.label || ""} ${o.full_label || ""} ${standaloneLabel(k)} ${k} ${g.title} ${p.page}`).toLowerCase().includes(q);
          return (MODE_RANK[o.mode] ?? 1) <= rank;
        });
        if (opts.length) groups.push({ title: unlisted ? "Settings OrcaSlicer doesn't show" : g.title, options: opts });
      }
      if (groups.length) out.push({ page: pageName, groups });
    }
    return out;
  }

  // The search box is created once and never replaced (rebuilding it while typing loses the cursor);
  // render() only rebuilds the tabs and settings below it.
  shell() {
    if (!this.main || !this.root.contains(this.main)) {
      this.root.innerHTML = `<div class="editor-head"><input class="search" type="search" placeholder="Search settings" data-search></div><div class="editor-main"></div>`;
      this.main = this.root.querySelector(".editor-main");
      this.search = this.root.querySelector("[data-search]");
      this.search.value = this.query;
    }
    return this.main;
  }

  render() {
    const main = this.shell();
    if (!S.catalog) {
      this.search.hidden = true;
      main.innerHTML = `<p class="muted small">${esc(S.state?.orca?.status === "failed"
        ? "Couldn't download OrcaSlicer's settings list: " + (S.state.orca.error || "") : "Loading OrcaSlicer's settings list…")}</p>`;
      return;
    }
    const { detail } = this.get();
    this.search.hidden = !detail;
    if (!detail) { main.innerHTML = `<p class="muted small">Choose a preset.</p>`; return; }
    const pages = this.pages();
    if (this.page >= pages.length) this.page = 0;
    const shown = this.query ? pages : pages.slice(this.page, this.page + 1);
    const openState = this.openGroups || (this.openGroups = new Set());
    const tabs = this.query ? "" : `<div class="tabs" role="tablist">${pages.map((p, i) =>
      `<button type="button" role="tab" class="tab${i === this.page ? " on" : ""}" data-page="${i}">${esc(p.page)}</button>`).join("")}</div>`;
    const body = shown.map((p) => p.groups.map((g) => {
      const id = `${p.page}/${g.title}`;
      const open = this.query || this.opts.allOpen || !openState.has("closed:" + id);
      return `<details class="group" ${open ? "open" : ""} data-group="${esc(id)}">
        <summary>${this.query ? `<span class="muted">${esc(p.page)} ›</span> ` : ""}${esc(g.title)}</summary>
        ${this.rows(g.options)}
      </details>`;
    }).join("")).join("");
    main.innerHTML = `${tabs}
      <div class="editor-body">${body || `<p class="muted small">${this.query ? "No settings match." : "Nothing to show in this mode."}</p>`}</div>`;
  }

  parts(key) {
    const o = S.catalog.options[key];
    const { detail, edits } = this.get();
    const v = valueOf(detail, edits, key);
    const unsaved = edits && key in edits;
    const own = !unsaved && detail.own?.includes(key) && detail.inherits;
    const sv = scalar(v);
    const label = esc(o.label || o.full_label || key);
    const unit = o.sidetext ? `<span class="unit">${esc(o.sidetext)}</span>` : "";
    const ro = o.readonly || this.opts.readonly ? "disabled" : "";
    let ctl;
    const id = `f-${this.type}-${key}`;
    switch (BED_FILES[key] ? "bedfile" : o.type) {
      case "bedfile": {
        // an uploaded file, stored on the server; the preset keeps its name (a desktop OrcaSlicer path shows as such)
        const name = String(sv ?? "").trim(), desktop = /[\\/]/.test(name);
        const shown = !name ? `<span class="muted">None</span>`
          : desktop ? `${esc(name.split(/[\\/]/).pop())} <span class="muted">(a file on the OrcaSlicer computer: upload it here to see it)</span>`
          : esc(name.replace(/-[0-9a-f]{10}(\.[a-z]+)$/i, "$1"));
        ctl = `<span class="bed-file" id="${id}">${shown}</span>
          <button type="button" class="btn small-btn" data-bed-upload="${key}" ${ro}>Upload…</button>
          ${name ? `<button type="button" class="btn small-btn" data-bed-clear="${key}" ${ro}>Remove</button>` : ""}
          <input type="file" hidden accept="${BED_FILES[key]}" data-bed-file="${key}">`;
        break;
      }
      case "bool":
        ctl = `<label class="switch"><input id="${id}" type="checkbox" data-key="${key}" ${sv === "1" || sv === "true" || sv === true ? "checked" : ""} ${ro}><span></span></label>`;
        break;
      case "enum": {
        const vals = o.enum_values || [];
        const labels = o.enum_labels || vals;
        const has = vals.includes(sv);
        ctl = `<select id="${id}" data-key="${key}" ${ro}>${has ? "" : `<option selected>${esc(sv ?? "")}</option>`}${vals.map((x, i) =>
          `<option value="${esc(x)}"${x === sv ? " selected" : ""}>${esc(labels[i] || x)}</option>`).join("")}</select>`;
        break;
      }
      case "int": case "float":
        ctl = `<input id="${id}" type="number" step="any" inputmode="decimal" data-key="${key}" value="${esc(sv ?? "")}" ${o.min != null ? `min="${o.min}"` : ""} ${o.max != null ? `max="${o.max}"` : ""} ${ro}>`;
        break;
      case "percent":
        ctl = `<input id="${id}" type="number" step="any" inputmode="decimal" data-key="${key}" data-percent="1" value="${esc(String(sv ?? "").replace("%", ""))}" ${ro}><span class="unit">%</span>`;
        break;
      case "points":
        ctl = `<input id="${id}" type="text" data-key="${key}" data-points="1" value="${esc((Array.isArray(v) ? v : [v]).join(", "))}" ${ro}>`;
        break;
      case "string":
        ctl = o.multiline
          ? `<textarea id="${id}" data-key="${key}" rows="${Math.min(14, Math.max(3, String(sv ?? "").split("\n").length + 1))}" spellcheck="false" ${ro}>${esc(sv ?? "")}</textarea>`
          : `<input id="${id}" type="text" data-key="${key}" value="${esc(sv ?? "")}" ${ro}>`;
        break;
      default:
        ctl = `<input id="${id}" type="text" data-key="${key}" value="${esc(sv ?? "")}" ${ro}>`;
    }
    const wide = o.type === "string" && o.multiline;
    const reset = unsaved ? `<button type="button" class="reset" data-reset="${key}" title="Undo this change" aria-label="Undo this change">↺</button>`
      : own && detail.parent && key in detail.parent && !this.opts.readonly && detail.editable
        ? `<button type="button" class="reset own" data-parent="${key}" title="Use the value from ${esc(detail.inherits)}" aria-label="Use the inherited value">⤺</button>` : "";
    return { o, id, label, wide, unsaved, own, ctl: `${ctl}${o.type !== "percent" ? unit : ""}${reset}` };
  }

  field(key) {
    const p = this.parts(key);
    const help = p.o.tooltip ? `<button type="button" class="help" aria-label="About this setting">?</button>` : "";
    // on its own (not inside its named row), a setting gets a name that says what it is
    return `<div class="opt${p.wide ? " wide" : ""}${p.unsaved ? " unsaved" : p.own ? " own" : ""}" data-opt="${key}">
      <label for="${p.id}" class="opt-label">${esc(standaloneLabel(key))}${help}</label>
      <div class="ctl">${p.ctl}</div>
      ${p.o.tooltip ? `<p class="tip-text" hidden>${esc(p.o.tooltip)}<br><code>${key}</code></p>` : ""}
    </div>`;
  }

  // One setting inside a named row: its own short label (e.g. "First layer") above the control.
  sub(key) {
    const p = this.parts(key);
    return `<div class="sub${p.unsaved ? " unsaved" : p.own ? " own" : ""}" data-opt="${key}">
      <label for="${p.id}" class="sub-label">${SUB_LABELS[key] || p.label}</label><div class="ctl">${p.ctl}</div></div>`;
  }

  // OrcaSlicer's named rows (e.g. "Cool Plate": first layer + other layers): one label, controls side by side.
  lineRow(keys) {
    const first = S.catalog.options[keys[0]];
    const tip = first.line_tooltip || first.tooltip;
    const edits = this.get().edits || {};
    const state = keys.some((k) => k in edits) ? " unsaved" : "";
    return `<div class="opt line${state}" data-line="${keys.join(",")}">
      <span class="opt-label">${esc(first.line)}${tip ? `<button type="button" class="help" aria-label="About this setting">?</button>` : ""}</span>
      <div class="ctls">${keys.map((k) => this.sub(k)).join("")}</div>
      ${tip ? `<p class="tip-text" hidden>${esc(tip)}<br><code>${keys.join(", ")}</code></p>` : ""}
    </div>`;
  }

  rows(keys) {
    // consecutive settings that OrcaSlicer shows in one named row are rendered together
    const out = [];
    for (let i = 0; i < keys.length;) {
      const line = S.catalog.options[keys[i]].line;
      let j = i + 1;
      while (line && j < keys.length && S.catalog.options[keys[j]].line === line) j++;
      out.push(j - i > 1 ? this.lineRow(keys.slice(i, j)) : this.field(keys[i]));
      i = j;
    }
    return out.join("");
  }

  onInput(e, commit) {
    if (e.target.matches("[data-bed-file]")) { if (commit) this.uploadBedFile(e.target); return; }
    if (e.target.matches("[data-search]")) {
      if (this.query !== e.target.value) { this.query = e.target.value; this.render(); }
      return;
    }
    const k = e.target.dataset.key;
    if (!k) return;
    if (!commit && e.target.type !== "checkbox" && e.target.tagName !== "SELECT") return;   // text: wait for change
    const o = S.catalog.options[k];
    const { detail, edits } = this.get();
    const old = valueOf(detail, {}, k);
    let v;
    if (e.target.type === "checkbox") v = e.target.checked ? "1" : "0";
    else if (e.target.dataset.percent) v = `${e.target.value}%`;
    else if (e.target.dataset.points) v = e.target.value.split(",").map((x) => x.trim()).filter(Boolean);
    else v = e.target.value;
    if (o.type === "int" || o.type === "float" || e.target.dataset.percent) {
      const n = parseFloat(e.target.value);
      if (Number.isNaN(n) || (o.min != null && n < o.min) || (o.max != null && n > o.max)) {
        e.target.classList.add("bad");
        toast(`${o.label || k}: ${o.min != null ? `min ${o.min}` : ""}${o.max != null ? ` max ${o.max}` : ""}`.trim() || "Not a number", "warn");
        return;
      }
      e.target.classList.remove("bad");
    }
    const nv = o.type === "points" ? v : withScalar(old, v);
    this.set(k, same(nv, old) ? undefined : nv);
    this.refreshField(k);
  }

  onClick(e) {
    const tab = e.target.closest("[data-page]");
    if (tab) { this.page = Number(tab.dataset.page); this.render(); this.root.querySelector(".editor-body")?.scrollTo?.(0, 0); return; }
    const help = e.target.closest(".help");
    if (help) {
      e.preventDefault();
      const t = help.closest(".opt")?.querySelector(".tip-text");
      if (t) t.hidden = !t.hidden;
      return;
    }
    const up = e.target.closest("[data-bed-upload]");
    if (up) { this.root.querySelector(`[data-bed-file="${up.dataset.bedUpload}"]`)?.click(); return; }
    const clr = e.target.closest("[data-bed-clear]");
    if (clr) { this.setBedFile(clr.dataset.bedClear, ""); return; }
    const r = e.target.closest("[data-reset]");
    if (r) { this.set(r.dataset.reset, undefined); this.refreshField(r.dataset.reset); return; }
    const p = e.target.closest("[data-parent]");
    if (p) {
      const { detail } = this.get();
      this.set(p.dataset.parent, detail.parent[p.dataset.parent]);
      this.refreshField(p.dataset.parent);
      return;
    }
    const sum = e.target.closest("summary");
    if (sum) {
      const d = sum.parentElement;
      const id = "closed:" + d.dataset.group;
      setTimeout(() => { if (d.open) this.openGroups.delete(id); else this.openGroups.add(id); }, 0);
    }
  }

  /** Upload a bed model / texture; the server keeps it and the preset gets its name, as an unsaved change. */
  async uploadBedFile(input) {
    const k = input.dataset.bedFile, f = input.files?.[0];
    input.value = "";
    if (!f) return;
    const fd = new FormData();
    fd.append("file", f, f.name);
    try {
      const r = await apiJson("/api/beds", { method: "POST", body: fd });
      this.setBedFile(k, r.name);
      toast(`Uploaded ${f.name}: save the printer preset to keep it.`);
    } catch (e) { toast(`Couldn't upload ${f.name}: ${e.message}`, "err"); }
  }

  setBedFile(k, name) {
    const { detail } = this.get();
    const old = String(scalar(valueOf(detail, {}, k)) ?? "");
    this.set(k, name === old ? undefined : name);
    this.refreshField(k);
  }

  refreshField(k) {
    const el = this.root.querySelector(`[data-opt="${k}"]`);
    if (!el) return;
    const line = el.closest("[data-line]");
    if (line) line.outerHTML = this.lineRow(line.dataset.line.split(","));
    else el.outerHTML = this.field(k);
  }
}

/* ================================================================ main pickers + process editor */

let processEditor = null;

async function loadDetail(t) {
  const name = S.selected[t];
  S.detail[t] = name ? await apiJson(presetUrl(t, name)) : null;
}

export async function refreshLists(keepEdits = false) {
  const q = new URLSearchParams();
  for (const t of TYPES) if (S.selected[t]) q.set(t, S.selected[t]);
  const r = await apiJson(`/api/presets?${q}`);
  S.lists = r.presets;
  const changed = TYPES.filter((t) => S.selected[t] !== r.selected[t]);
  S.selected = r.selected;
  for (const t of TYPES) if (changed.includes(t) && !keepEdits) S.edits[t] = {};
  await Promise.all(TYPES.map(loadDetail));
  loadSlots();          // filament slots are kept per printer
  renderPickers();
  if (changed.includes("machine") || !S.bedType) chooseBed();
  renderBed();
  processEditor?.render();
  remember();
  onChange("presets");
}

function remember() { store.set("selected", S.selected); }

function optionList(rows, chosen) {
  const groups = { user: [], orca: [], system: [] };
  for (const r of rows) (groups[r.source] || groups.system).push(r);
  return Object.entries(groups).filter(([, v]) => v.length).map(([src, v]) =>
    `<optgroup label="${SOURCE_LABEL[src]}">${v.map((r) =>
      `<option value="${esc(r.name)}"${r.name === chosen ? " selected" : ""}>${esc(r.name)}${r.compatible === false ? " (incompatible)" : ""}</option>`).join("")}</optgroup>`).join("");
}

function editsCount(t) { return Object.keys(S.edits[t]).length; }

function renderPickers() {
  renderSlots();
  for (const t of TYPES) {
    const sel = $(`pick-${t}`);
    sel.innerHTML = S.lists[t].length ? optionList(S.lists[t], S.selected[t]) : `<option value="">No ${TYPE_LABEL[t].toLowerCase()} presets</option>`;
    const n = editsCount(t);
    $(`mod-${t}`).textContent = n ? `${n} unsaved` : "";
    $(`mod-${t}`).hidden = !n;
  }
  const n = editsCount("process"), st = saving.process, busy = st === "post";
  if (barNote?.kind === "err" && !n) setBarNote(null);    // nothing left to save: the failure no longer applies
  const bar = $("process-bar");
  bar.hidden = !n && !st && !barNote;
  bar.dataset.state = busy ? "saving" : barNote?.kind || "";
  const unsaved = `${n} unsaved change${n === 1 ? "" : "s"}`;
  $("process-bar-text").textContent = busy ? `Saving ${unsaved}…`
    : barNote?.kind === "err" ? `${barNote.text} · ${unsaved}, not saved`
    : barNote ? (n ? `${barNote.text} · ${unsaved} made since` : `${barNote.text} ✓`)
    : `${unsaved} · used when you slice`;
  $("process-save").textContent = busy ? "Saving…" : "Save";
  $("process-save").disabled = !!st || !n || !S.detail.process?.editable;
  $("process-saveas").disabled = !!st || !S.detail.process;
  $("process-discard").disabled = !!st || !n;
}

async function choose(t, name) {
  if (editsCount(t) && !(await confirmBox(`Discard ${editsCount(t)} unsaved ${TYPE_LABEL[t].toLowerCase()} change(s)?`, "Discard"))) {
    renderPickers();
    return;
  }
  S.selected[t] = name;
  S.edits[t] = {};
  if (t === "machine") await refreshLists();
  else { await loadDetail(t); renderPickers(); renderBed(); if (t === "process") processEditor.render(); remember(); onChange("presets"); }
}

// One save at a time per editor. `saving[t]` is "ask" while the name dialog is open and "post" while the save runs;
// the Save buttons are disabled for both. `barNote` is the bar's last outcome (Saved / Couldn't save).
const saving = { machine: null, process: null, filament: null };
let barNote = null, barNoteTimer;

const sameValue = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** After a save went through: drop the edits that were sent (unless changed again while saving); later edits stay. */
function dropSent(edits, sent) {
  for (const [k, v] of Object.entries(sent)) if (k in edits && sameValue(edits[k], v)) delete edits[k];
}

function setBarNote(text, kind) {
  clearTimeout(barNoteTimer);
  barNote = text ? { text, kind } : null;
  if (kind === "ok") barNoteTimer = setTimeout(() => { barNote = null; renderPickers(); }, 3000);
}

async function saveEdits(t, asNew) {
  if (saving[t]) return;                    // a second click while saving would race the first (and could save stale values)
  saving[t] = "ask";
  try {
    const d = S.detail[t];
    let name = d.name, inherits = d.inherits, replace = d.name;
    if (asNew || !d.editable) {
      renderPickers();
      name = await ask(`Save ${TYPE_LABEL[t].toLowerCase()} preset as`, d.editable ? `${d.name} copy` : `${d.name} (mine)`, "Save");
      if (!name) return;
      inherits = d.editable ? d.inherits : d.name;   // a copy of someone else's preset inherits from it, like OrcaSlicer
      replace = undefined;
    }
    const sent = { ...S.edits[t] };
    const values = { ...d.values, ...sent };
    saving[t] = "post";
    if (t === "process") setBarNote(null);
    renderPickers();
    try {
      await postJson(`/api/presets/${t}`, { name, inherits, values, replace });
    } catch (e) {
      if (t === "process") setBarNote(`Couldn't save: ${e.message}`, "err");
      toast(`Couldn't save: ${e.message}`, "err");
      return;
    }
    // The server now holds `values`: take them as the preset's values before anything else awaits, so nothing
    // (another save, slicing) can see the old values with the sent edits already gone.
    S.detail[t] = { ...d, name, inherits, values, editable: true, own: [...new Set([...(d.own || []), ...Object.keys(sent)])] };
    S.selected[t] = name;
    dropSent(S.edits[t], sent);
    if (t === "process") setBarNote(`Saved "${name}"`, "ok");
    toast(`Saved "${name}"`);
    try { await refreshLists(true); } catch (e) { toast(e.message, "err"); }
  } finally {
    saving[t] = null;
    renderPickers();
  }
}

/* ================================================================ plate type */
// OrcaSlicer's "plate type" (curr_bed_type) picks which of the filament's bed temperatures is used.
const BED_TEMP_KEY = {
  "Cool Plate": "cool_plate_temp", "Engineering Plate": "eng_plate_temp", "High Temp Plate": "hot_plate_temp",
  "Textured PEI Plate": "textured_plate_temp", "Textured Cool Plate": "textured_cool_plate_temp", "Supertack Plate": "supertack_plate_temp",
};

function bedOptions() {
  const o = S.catalog?.options?.curr_bed_type;
  const vals = o?.enum_values?.length ? o.enum_values : Object.keys(BED_TEMP_KEY);
  return vals.map((v, i) => ({ v, label: o?.enum_labels?.[i] || v }));
}

function chooseBed() {
  // saved for this printer on the server; otherwise the printer preset's "Default bed type"; otherwise OrcaSlicer's default
  const vals = bedOptions().map((x) => x.v);
  const m = S.selected.machine;
  const saved = S.state?.bed_types?.[m];
  const legacy = (store.get("bed") || {})[m];          // chosen in this browser before it was saved per printer
  const preset = scalar(S.detail.machine?.values?.default_bed_type);
  S.bedType = [saved, legacy, preset, S.defaults.curr_bed_type].find((v) => v && vals.includes(v)) || vals[0];
  if (!saved && legacy === S.bedType && m && S.state) setBedType(S.bedType).catch(() => {});   // move it to the server once
}

const bedLabel = (v) => bedOptions().find((b) => b.v === v)?.label || v;
export const bedChoices = () => bedOptions();

function renderBed() {
  // one line under Filament: the bed temperatures this filament gets on the printer's plate, and a Change link
  const info = $("bed-info");
  if (!info) return;
  const key = BED_TEMP_KEY[S.bedType];
  const f = S.detail.filament;
  if (!key || !f || !S.bedType) { info.innerHTML = ""; return; }
  const first = Number(scalar(valueOf(f, S.edits.filament, `${key}_initial_layer`)));
  const other = Number(scalar(valueOf(f, S.edits.filament, key)));
  const zero = !first && !other;
  const plate = `<b>${esc(bedLabel(S.bedType))}</b>`;
  info.classList.toggle("warn", zero);
  info.innerHTML = (zero
    ? `No bed temperature for ${plate} in this filament (0 °C): the bed won't be heated.`
    : `Bed ${first || 0} °C first layer · ${other || 0} °C after, on ${plate}`) +
    ` <button type="button" class="link" id="bed-change">Change</button>`;
}

export async function setBedType(v) {
  if (!bedOptions().some((b) => b.v === v) || !S.selected.machine) return false;
  S.bedType = v;
  renderBed();
  await postJson("/api/bed-type", { machine: S.selected.machine, bed_type: v });
  if (S.state) (S.state.bed_types ||= {})[S.selected.machine] = v;
  const all = store.get("bed") || {};
  delete all[S.selected.machine];
  store.set("bed", all);
  return true;
}

async function changeBed() {
  const dlg = $("bed-dlg");
  $("bed-dlg-title").textContent = `Plate type for ${S.selected.machine}`;
  $("bed-select").innerHTML = bedOptions().map((b) => `<option value="${esc(b.v)}"${b.v === S.bedType ? " selected" : ""}>${esc(b.label)}</option>`).join("");
  dlg.returnValue = "";
  dlg.showModal();
  await new Promise((r) => dlg.addEventListener("close", r, { once: true }));
  const v = $("bed-select").value;
  if (dlg.returnValue !== "ok" || v === S.bedType) return;
  try {
    await setBedType(v);
    toast(`${S.selected.machine}: ${bedLabel(v)}`);
    onChange("edits");          // the bed temperature changed, so any slice is out of date
  } catch (e) { toast(e.message, "err"); }
}

/* ================================================================ profile manager */

const PM = { type: "machine", name: null, detail: null, edits: {}, editor: null, list: [], filter: "", view: "list",
  saving: null, note: null };   // saving: "ask" | "post" while a save is under way; note: its outcome (Saved / Couldn't save)

function pmSetType(type) {
  // one place that switches the window to a preset type: the tabs, the list and the settings editor together
  PM.type = type;
  PM.editor.type = type;
  PM.editor.page = 0;
  PM.editor.query = "";
  if (PM.editor.search) PM.editor.search.value = "";
  PM.editor.openGroups = null;
  PM.filter = "";
  $("pm-filter").value = "";
}

async function pmOpen(type = "machine") {
  pmSetType(type);
  PM.name = S.selected[type];
  PM.edits = {};
  $("pm").showModal();
  await pmLoadList();
  await pmSelect(PM.name);
}

async function pmLoadList() {
  const q = new URLSearchParams({ all: "1" });
  for (const t of TYPES) if (S.selected[t]) q.set(t, S.selected[t]);
  const r = await apiJson(`/api/presets?${q}`);
  PM.list = r.presets[PM.type];
  pmRenderList();
  for (const b of document.querySelectorAll("#pm [data-pm-type]")) b.classList.toggle("on", b.dataset.pmType === PM.type);
}

function pmRenderList() {
  const f = PM.filter.toLowerCase();
  const rows = PM.list.filter((r) => !f || r.name.toLowerCase().includes(f));
  const bySrc = { user: [], orca: [], system: [] };
  for (const r of rows) (bySrc[r.source] || bySrc.system).push(r);
  $("pm-list").innerHTML = Object.entries(bySrc).filter(([, v]) => v.length).map(([src, v]) =>
    `<li class="pm-head">${SOURCE_LABEL[src]} <span class="muted">${v.length}</span></li>` + v.map((r) =>
      `<li class="pm-item${r.name === PM.name ? " sel" : ""}" data-name="${esc(r.name)}">
        <span class="name">${esc(r.name)}</span>
        ${r.inherits ? `<span class="muted small">from ${esc(r.inherits)}</span>` : ""}
      </li>`).join("")).join("") || `<li class="muted small pm-empty">Nothing here yet.</li>`;
}

async function pmSelect(name) {
  if (PM.saving) { toast("Still saving: wait a moment.", "warn"); return; }
  if (Object.keys(PM.edits).length && !(await confirmBox("Discard your unsaved changes to this preset?", "Discard"))) return;
  PM.name = name;
  PM.edits = {};
  PM.note = null;
  PM.detail = name ? await apiJson(presetUrl(PM.type, name)) : null;
  pmRenderList();
  pmRenderDetail();
  document.querySelector("#pm .pm-body").classList.toggle("show-detail", !!name);
}

function pmRenderDetail() {
  const d = PM.detail;
  $("pm-title").textContent = d ? d.name : "";
  $("pm-sub").textContent = d ? `${SOURCE_LABEL[d.source]}${d.vendor ? " · " + d.vendor : ""}${d.inherits ? " · inherits " + d.inherits : ""}` : "";
  const n = Object.keys(PM.edits).length, st = PM.saving, busy = st === "post";
  if (PM.note?.kind === "err" && !n) PM.note = null;
  $("pm-save").textContent = busy ? "Saving…" : "Save";
  $("pm-save").disabled = !!st || !d || !d.editable || !n;
  $("pm-saveas").disabled = !!st || !d;
  $("pm-rename").hidden = $("pm-delete").hidden = !d?.editable;
  $("pm-export").disabled = !d;
  $("pm-use").disabled = !d || d.name === S.selected[PM.type];
  const unsaved = `${n} unsaved change${n === 1 ? "" : "s"}`;
  $("pm-status").textContent = busy ? `Saving ${unsaved}…`
    : PM.note?.kind === "err" ? `${PM.note.text} · ${unsaved}, not saved`
    : PM.note ? (n ? `${PM.note.text} · ${unsaved} made since` : `${PM.note.text} ✓`)
    : d && !d.editable ? "Read-only: save a copy to change it." : n ? unsaved : "";
  $("pm-status").dataset.state = busy ? "saving" : PM.note?.kind || "";
  PM.editor.render();
}

async function pmSave(asNew) {
  if (PM.saving) return;                    // one save at a time: a second click could save stale values over the first
  PM.saving = "ask";
  const t = PM.type;
  try {
    const d = PM.detail;
    let name = d.name, inherits = d.inherits, replace = d.name;
    if (asNew) {
      pmRenderDetail();
      name = await ask(`New ${TYPE_LABEL[t].toLowerCase()} preset name`, d.editable ? `${d.name} copy` : `${d.name} (mine)`, "Save");
      if (!name) return;
      inherits = d.editable ? d.inherits : d.name;
      replace = undefined;
    }
    const sent = { ...PM.edits };
    const values = { ...d.values, ...sent };
    PM.saving = "post";
    PM.note = null;
    pmRenderDetail();
    try {
      await postJson(`/api/presets/${t}`, { name, inherits, values, replace });
    } catch (e) {
      PM.note = { text: `Couldn't save: ${e.message}`, kind: "err" };
      toast(`Couldn't save: ${e.message}`, "err");
      return;
    }
    // Take the saved values now, before anything else awaits (see saveEdits); edits made while saving stay.
    PM.name = name;
    PM.detail = { ...d, name, inherits, values, editable: true, source: "user", own: [...new Set([...(d.own || []), ...Object.keys(sent)])] };
    dropSent(PM.edits, sent);
    PM.note = { text: `Saved "${name}"`, kind: "ok" };
    toast(`Saved "${name}"`);
    try {
      await pmLoadList();
      if (PM.type === t && PM.name === name) { PM.detail = await apiJson(presetUrl(t, name)); pmRenderList(); }
      await refreshLists(true);
    } catch (e) { toast(e.message, "err"); }
  } finally {
    PM.saving = null;
    if (PM.type === t) pmRenderDetail();
  }
}

async function pmNew() {
  const parentList = PM.list;
  const dlg = $("newp");
  $("newp-title").textContent = `New ${TYPE_LABEL[PM.type].toLowerCase()} preset`;
  $("newp-name").value = "";
  $("newp-parent").innerHTML = optionList(parentList, PM.name || S.selected[PM.type]);
  dlg.returnValue = "";
  dlg.showModal();
  $("newp-name").focus();
  await new Promise((r) => dlg.addEventListener("close", r, { once: true }));
  if (dlg.returnValue !== "ok") return;
  const name = $("newp-name").value.trim();
  const parent = $("newp-parent").value;
  if (!name) return;
  try {
    const pd = await apiJson(presetUrl(PM.type, parent));
    // like OrcaSlicer: a new preset inherits from a system/OrcaSlicer preset, or copies one of yours
    const inherits = pd.source === "user" ? pd.inherits : parent;
    await postJson(`/api/presets/${PM.type}`, { name, inherits, values: pd.values });
    toast(`Created "${name}"`);
    await pmLoadList();
    await pmSelect(name);
    await refreshLists(true);
  } catch (e) { toast(e.message, "err"); }
}

async function pmRename() {
  const d = PM.detail;
  const name = await ask("Rename preset", d.name, "Rename");
  if (!name || name === d.name) return;
  try {
    await postJson(`/api/presets/${PM.type}`, { name, inherits: d.inherits, values: { ...d.values, ...PM.edits }, replace: d.name });
    if (S.selected[PM.type] === d.name) S.selected[PM.type] = name;
    PM.edits = {};
    await pmLoadList();
    await pmSelect(name);
    await refreshLists(true);
  } catch (e) { toast(e.message, "err"); }
}

async function pmDelete() {
  const d = PM.detail;
  if (!(await confirmBox(`Delete "${d.name}"? This can't be undone.`, "Delete", true))) return;
  try {
    await api(presetUrl(PM.type, d.name), { method: "DELETE" });
    toast(`Deleted "${d.name}"`);
    PM.edits = {};
    await pmLoadList();
    await pmSelect(null);
    await refreshLists();
  } catch (e) { toast(e.message, "err"); }
}

async function pmImport(files) {
  const fd = new FormData();
  for (const f of files) fd.append("file", f, f.name);
  try {
    const { results } = await apiJson("/api/presets-import", { method: "POST", body: fd });
    const ok = results.filter((r) => r.name && !r.skipped && !r.error);
    const bad = results.filter((r) => r.skipped || r.error);
    toast(`Imported ${ok.length} preset${ok.length === 1 ? "" : "s"}${bad.length ? `; ${bad.length} skipped (${bad.map((b) => b.name || b.file).join(", ")}: ${bad[0].skipped || bad[0].error})` : ""}`, bad.length ? "warn" : "ok");
    await pmLoadList();
    if (ok.length) {
      const first = ok.find((r) => r.type === PM.type) || ok[0];
      if (first.type !== PM.type) { pmSetType(first.type); await pmLoadList(); }
      await pmSelect(first.name);
    }
    await refreshLists(true);
  } catch (e) { toast(e.message, "err"); }
}

async function pmExportMine() {
  const all = await apiJson(`/api/presets?all=1&machine=${encodeURIComponent(S.selected.machine || "")}`);
  const mine = TYPES.flatMap((t) => all.presets[t].filter((p) => p.source === "user").map((p) => [t, p.name]));
  if (!mine.length) { toast("You haven't made any presets yet.", "warn"); return; }
  const r = await api("/api/presets-export", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ items: mine }) });
  saveBlob(await r.blob(), "bicuslicer-presets.zip");
}

function wirePM() {
  PM.editor = new Editor($("pm-editor"), "machine", () => ({ detail: PM.detail, edits: PM.edits }), (k, v) => {
    if (v === undefined) delete PM.edits[k]; else PM.edits[k] = v;
    pmRenderDetail();
  });
  for (const b of document.querySelectorAll("#pm [data-pm-type]")) {
    b.addEventListener("click", async () => {
      if (PM.saving) { toast("Still saving: wait a moment.", "warn"); return; }
      if (Object.keys(PM.edits).length && !(await confirmBox("Discard your unsaved changes to this preset?", "Discard"))) return;
      PM.edits = {};
      pmSetType(b.dataset.pmType);
      await pmLoadList();
      await pmSelect(S.selected[PM.type]);
    });
  }
  $("pm-filter").addEventListener("input", (e) => { PM.filter = e.target.value; pmRenderList(); });
  $("pm-list").addEventListener("click", (e) => { const li = e.target.closest(".pm-item"); if (li) pmSelect(li.dataset.name); });
  $("pm-back").addEventListener("click", () => document.querySelector("#pm .pm-body").classList.remove("show-detail"));
  $("pm-save").addEventListener("click", () => pmSave(false));
  $("pm-saveas").addEventListener("click", () => pmSave(true));
  $("pm-rename").addEventListener("click", pmRename);
  $("pm-delete").addEventListener("click", pmDelete);
  $("pm-export").addEventListener("click", () => download(`${presetUrl(PM.type, PM.detail.name)}/export`));
  $("pm-use").addEventListener("click", async () => { await choose(PM.type, PM.detail.name); pmRenderDetail(); toast(`Using "${PM.detail.name}"`); });
  $("pm-new").addEventListener("click", pmNew);
  $("pm-import").addEventListener("change", (e) => { const f = [...e.target.files]; e.target.value = ""; if (f.length) pmImport(f); });
  $("pm-export-mine").addEventListener("click", () => pmExportMine().catch((e) => toast(e.message, "err")));
  $("pm-wizard").addEventListener("click", () => { $("pm").close(); openWizard(true); });
  $("pm-close").addEventListener("click", async () => {
    if (Object.keys(PM.edits).length && !(await confirmBox("Close without saving your changes?", "Close"))) return;
    PM.edits = {};
    $("pm").close();
  });
  $("pm").addEventListener("cancel", (e) => { if (Object.keys(PM.edits).length) { e.preventDefault(); $("pm-close").click(); } });
}

/* ================================================================ first-run setup */

const W = { vendors: null, chosen: new Set(), filter: "" };

export async function openWizard(adding = false) {
  W.adding = adding;
  W.chosen = new Set(adding ? S.state?.machines_enabled || [] : []);
  wizStep("intro");
  showSetupStatus();
  $("wiz-skip").hidden = !(S.state?.has_orca_presets || S.state?.has_user_presets);
  $("wiz").showModal();
}

function wizStep(step) {
  for (const s of document.querySelectorAll("#wiz [data-step]")) s.hidden = s.dataset.step !== step;
  if (step === "vendor") loadVendors();
}

async function loadVendors() {
  if (S.state?.orca?.status !== "ready") {
    $("wiz-vendors").innerHTML = `<p class="muted">${esc(setupStatus() || "The vendor library is still downloading.")} Try again in a minute.</p>`;
    return;
  }
  if (!W.vendors) {
    $("wiz-vendors").innerHTML = `<p class="muted"><span class="spinner"></span>Loading printers…</p>`;
    W.vendors = await apiJson("/api/vendors");
  }
  renderVendors();
}

function renderVendors() {
  $("wiz-vendor-done").disabled = !W.chosen.size;          // nothing chosen: nothing to finish with
  const f = W.filter.toLowerCase();
  const html = W.vendors.map((v) => {
    const models = v.models.filter((m) => !f || `${v.name} ${m.model}`.toLowerCase().includes(f));
    if (!models.length) return "";
    const picked = models.reduce((n, m) => n + m.presets.filter((p) => W.chosen.has(p.preset)).length, 0);
    return `<details class="vendor" ${f || picked ? "open" : ""}><summary>${esc(v.name)} <span class="muted small">${models.length} model${models.length === 1 ? "" : "s"}${picked ? ` · ${picked} chosen` : ""}</span></summary>
      ${models.map((m) => `<div class="model"><span class="model-name">${esc(m.model)}</span><span class="nozzles">${m.presets.map((p) =>
        `<label class="chip"><input type="checkbox" data-preset="${esc(p.preset)}" ${W.chosen.has(p.preset) ? "checked" : ""}>${esc(p.nozzle || "?")} mm</label>`).join("")}</span></div>`).join("")}
    </details>`;
  }).join("");
  $("wiz-vendors").innerHTML = html || `<p class="muted">No printers match.</p>`;
  $("wiz-count").textContent = W.chosen.size ? `${W.chosen.size} printer preset${W.chosen.size === 1 ? "" : "s"} chosen` : "";
}

async function wizFinish(body) {
  try {
    const r = await postJson("/api/setup", body);
    S.state = await apiJson("/api/state");
    $("wiz").close();
    if (r.created) S.selected.machine = r.created;
    else if (body.machines?.length && !S.lists.machine.some((m) => m.name === S.selected.machine)) S.selected.machine = body.machines[0];
    await refreshLists();
    toast(r.created ? `Created "${r.created}"` : "Printers saved");
  } catch (e) { toast(e.message, "err"); }
}

function wireWizard() {
  for (const b of document.querySelectorAll("#wiz [data-go]")) b.addEventListener("click", () => wizStep(b.dataset.go));
  $("wiz-skip").addEventListener("click", () => wizFinish({ machines: [], done: true, add: true }));
  $("wiz-filter").addEventListener("input", (e) => { W.filter = e.target.value; renderVendors(); });
  $("wiz-vendors").addEventListener("change", (e) => {
    const p = e.target.dataset.preset;
    if (!p) return;
    if (e.target.checked) W.chosen.add(p); else W.chosen.delete(p);
    $("wiz-count").textContent = W.chosen.size ? `${W.chosen.size} printer preset${W.chosen.size === 1 ? "" : "s"} chosen` : "";
    $("wiz-vendor-done").disabled = !W.chosen.size;
  });
  $("wiz-vendor-done").addEventListener("click", () => wizFinish({ machines: [...W.chosen], done: true }));
  $("wiz-custom-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    wizFinish({ machines: [...(S.state?.machines_enabled || [])], done: true,
      custom: Object.fromEntries(["name", "width", "depth", "height", "nozzle", "flavor"].map((k) => [k, f.get(k)])) });
  });
  $("wiz-close").addEventListener("click", () => $("wiz").close());
}

/* ================================================================ modes, init */

function setMode(m) {
  S.mode = m;
  store.set("mode", m);
  for (const b of document.querySelectorAll("[data-mode]")) b.classList.toggle("on", b.dataset.mode === m);
  processEditor?.render();
  if ($("pm").open) PM.editor.render();
}

/** What first-time setup is doing, for people waiting on it (the Windows app downloads OrcaSlicer itself first). */
export function setupStatus(o = S.state?.orca) {
  if (!o || o.status === "ready") return "";
  if (o.status === "installing") return `Step 1 of 2: downloading OrcaSlicer (about 200 MB)${o.progress != null ? `, ${Math.round(o.progress * 100)}%` : "…"}. This only happens once.`;
  if (o.status === "downloading") return `Downloading OrcaSlicer's printer library${o.progress != null ? `, ${Math.round(o.progress * 100)}%` : "…"}. This only happens once.`;
  if (o.status === "copying") return "Unpacking OrcaSlicer's printer library…";
  if (o.status === "failed") return `Setup failed: ${String(o.error || "unknown error").replace(/[.\s]+$/, "")}. Check the internet connection, then try again.`;
  return "Starting OrcaSlicer…";
}
function showSetupStatus() {
  const el = $("wiz-status"), t = setupStatus();
  if (!el) return;
  el.hidden = !t;
  const failed = S.state?.orca?.status === "failed";
  const o = S.state?.orca || {};
  const busy = !!t && !failed;
  el.innerHTML = esc(t) + (failed ? ` <button class="link" type="button" id="wiz-retry">Try again</button>` : "")
    + (busy ? `<progress class="wiz-progress"${o.progress != null ? ` value="${o.progress}" max="1"` : ""}></progress>` : "");
  el.classList.toggle("err", failed);
  // the printer choices need OrcaSlicer's library: locked until it's ready
  for (const b of document.querySelectorAll("#wiz .wiz-choices .choice")) b.disabled = !!t;
  $("wiz").classList.toggle("setting-up", !!t);
  if (failed) $("wiz-retry").onclick = async () => {
    try {
      await postJson("/api/setup/retry", {});
      S.state.orca.status = "starting";
      showSetupStatus();
      await loadCatalog();
    } catch (e) { toast(e.message, "err"); }
  };
}

async function loadCatalog() {
  for (let i = 0; ; i++) {
    S.state = await apiJson("/api/state");
    showSetupStatus();
    if (S.state.orca.status === "ready" || S.state.orca.status === "failed") break;
    processEditor?.render();
    await new Promise((r) => setTimeout(r, S.state.orca.status === "installing" ? 1500 : Math.min(2000 + i * 1000, 8000)));
  }
  if (S.state.orca.status === "ready") {
    [S.catalog, S.defaults] = await Promise.all([apiJson("/api/catalog"), apiJson("/api/defaults")]);
    chooseBed();
    renderBed();
  }
  processEditor?.render();
  if ($("pm").open) PM.editor.render();
}

export async function initSettings(changeCb) {
  onChange = changeCb;
  wireSlots();
  processEditor = new Editor($("process-editor"), "process", () => ({ detail: S.detail.process, edits: S.edits.process }), (k, v) => {
    if (v === undefined) delete S.edits.process[k]; else S.edits.process[k] = v;
    renderPickers();
    onChange("edits");
  });
  for (const t of TYPES) {
    $(`pick-${t}`).addEventListener("change", (e) => choose(t, e.target.value));
    $(`edit-${t}`).addEventListener("click", () => pmOpen(t).catch((e) => toast(e.message, "err")));
  }
  $("bed-info").addEventListener("click", (e) => { if (e.target.closest("#bed-change")) changeBed(); });
  $("process-save").addEventListener("click", () => saveEdits("process", false));
  $("process-saveas").addEventListener("click", () => saveEdits("process", true));
  $("process-discard").addEventListener("click", () => {
    if (saving.process) return;
    S.edits.process = {}; setBarNote(null); renderPickers(); processEditor.render(); onChange("edits");
  });
  for (const b of document.querySelectorAll("[data-mode]")) b.addEventListener("click", () => setMode(b.dataset.mode));
  $("open-profiles").addEventListener("click", () => pmOpen(S.selected.machine ? "machine" : "machine").catch((e) => toast(e.message, "err")));
  wirePM();
  wireWizard();
  setMode(S.mode);
  Object.assign(S.selected, store.get("selected") || {});
  processEditor.render();
  const catalog = loadCatalog();
  await refreshLists();
  S.state = S.state || await apiJson("/api/state");
  if (!S.state.setup_done) openWizard(false);
  await catalog;
  // no printer to slice for (setup never finished, or finished with none): offer the library again
  if ((!S.state.setup_done || !S.lists.machine?.length) && !$("wiz").open) openWizard(false);
}

export function machineValues() {
  const d = S.detail.machine;
  return d ? { ...d.values, ...S.edits.machine } : {};
}

/* ================================================================ per-part settings */

// The process preset as it will be sliced (saved values + unsaved edits), as the base for part overrides.
function processBase() {
  const d = S.detail.process;
  return { name: d?.name, values: { ...(d?.values || {}), ...S.edits.process }, own: [], parent: {}, inherits: "", editable: false };
}

class PartEditor extends Editor {
  render() {
    if (!S.catalog) { this.root.innerHTML = `<p class="muted small">Loading OrcaSlicer's settings list…</p>`; return; }
    const { edits } = this.get();
    const keys = Object.keys(edits || {}).filter((k) => S.catalog.options[k]);
    this.root.innerHTML = keys.length
      ? keys.map((k) => this.field(k).replace('class="reset"', 'class="reset remove" title="Remove: use the print settings value"')).join("")
      : `<p class="muted small part-empty">Uses the print settings. Add a setting to change it for this part only.</p>`;
  }
}

export function partOptionsAvailable() { return !!S.catalog?.part_options?.length; }

/** A settings list for one part. getOverrides() returns the part's overrides object (or null); onChange() after any change. */
export function createPartEditor(root, getOverrides, onChange) {
  const ed = new PartEditor(root, "process", () => ({ detail: processBase(), edits: getOverrides() || {} }), (k, v) => {
    const o = getOverrides();
    if (!o) return;
    if (v === undefined) delete o[k]; else o[k] = v;
    ed.render();
    onChange();
  });
  return ed;
}

/** Ask which per-part setting to add; resolves to a setting key or null. */
export function pickPartSetting(exclude = []) {
  return new Promise((resolve) => {
    const dlg = $("part-pick");
    const list = $("pp-list");
    const search = $("pp-search");
    const allowed = new Set(S.catalog?.part_options || []);
    const skip = new Set(exclude);
    const rank = MODE_RANK[S.mode] ?? 0;
    const render = () => {
      const q = search.value.trim().toLowerCase();
      const html = [];
      for (const p of S.catalog?.layouts?.process || []) {
        for (const g of p.groups) {
          const keys = g.options.filter((k) => {
            const o = S.catalog.options[k];
            if (!o || !allowed.has(k) || skip.has(k)) return false;
            if (q) return `${o.label || ""} ${o.full_label || ""} ${standaloneLabel(k)} ${k} ${g.title} ${p.page}`.toLowerCase().includes(q);
            return (MODE_RANK[o.mode] ?? 1) <= rank;
          });
          if (!keys.length) continue;
          html.push(`<li class="pp-head">${esc(p.page)} › ${esc(g.title)}</li>` + keys.map((k) =>
            `<li><button type="button" class="pp-item" data-key="${k}">${esc(standaloneLabel(k))}</button></li>`).join(""));
        }
      }
      list.innerHTML = html.join("") || `<li class="muted small">${q ? "No per-part settings match." : "Nothing in this mode: try Advanced or Expert, or search."}</li>`;
    };
    const onClick = (e) => { const b = e.target.closest("[data-key]"); if (b) { dlg.returnValue = b.dataset.key; dlg.close(); } };
    search.value = "";
    render();
    search.oninput = render;
    list.addEventListener("click", onClick);
    dlg.returnValue = "";
    dlg.showModal();
    search.focus();
    dlg.addEventListener("close", () => {
      list.removeEventListener("click", onClick);
      resolve(dlg.returnValue && dlg.returnValue !== "cancel" ? dlg.returnValue : null);
    }, { once: true });
  });
}

/** The value a newly added part setting starts from: what the process would use. */
export function processValue(key) {
  return valueOf(processBase(), {}, key);
}

/* ================================================================ projects */

/** Restore a project's presets and unsaved edits. Returns the preset names that aren't available here. */
export async function applyProjectPresets(presets = {}, edits = {}) {
  for (const t of TYPES) if (presets[t]) S.selected[t] = presets[t];
  for (const t of TYPES) S.edits[t] = { ...(edits?.[t] || {}) };
  await refreshLists(true);
  return TYPES.filter((t) => presets[t] && S.selected[t] !== presets[t]).map((t) => `${TYPE_LABEL[t].toLowerCase()} "${presets[t]}"`);
}

/* ================================================================ settings from an opened OrcaSlicer / Bambu project */

// Never taken from a downloaded project: post-processing runs programs on the slicing machine, G-code is the
// printer's business, and filament slots refer to the project's (multi-material) printer, not yours.
const NEVER_FROM_PROJECT = /^(post_process|filename_format|notes|.*gcode.*|.*_filament|filament_.*|flush_.*|wipe_tower_.*|prime_tower_.*|enable_prime_tower|inherits|name|print_settings_id|compatible_.*|from|version|setting_id|instantiation)$/;
const asText = (v) => (Array.isArray(v) ? v.map(String).join(",") : String(v ?? ""));

/** The print settings in a project (its whole config) that differ from yours: { quality: {k: v}, speed: {k: v} }. */
export function projectSettingsDiff(cfg) {
  const out = { quality: {}, speed: {}, groups: [] };     // groups: [section, [labels]] of the quality changes, for showing
  const mine = S.detail.process?.values;
  if (!cfg || !mine) return out;
  for (const p of S.catalog?.layouts?.process || []) {
    const speedPage = /speed/i.test(p.page);
    for (const g of p.groups) for (const k of g.options) {
      if (!(k in cfg) || NEVER_FROM_PROJECT.test(k)) continue;
      // compare with what you'd slice with now: your edit, else the preset, else OrcaSlicer's default
      const cur = valueOf(S.detail.process, S.edits.process, k);
      if (cur === undefined || asText(cfg[k]) === asText(cur)) continue;
      // an old-style value (e.g. 0 for what is now a choice) is read by OrcaSlicer as its new equivalent: can't compare
      const ev = S.catalog.options[k]?.enum_values;
      if (ev?.length && !ev.includes(asText(cur))) continue;
      const v = Array.isArray(cfg[k]) && !Array.isArray(cur) ? cfg[k][0] : cfg[k];
      const speed = speedPage || /accel|jerk|speed/.test(k);
      (speed ? out.speed : out.quality)[k] = v;
      if (!speed) {
        const lab = S.catalog.options[k]?.label || k;
        const last = out.groups[out.groups.length - 1];
        if (last && last[0] === g.title) last[1].push(lab); else out.groups.push([g.title, [lab]]);
      }
    }
  }
  return out;
}

/** Take setting changes as unsaved edits to the print settings (like typing them in). */
/** Take filament setting changes as unsaved edits (calibration results). */
export function applyMachineEdits(changes) {
  Object.assign(S.edits.machine, changes);
  renderPickers();
  onChange("edits");
}

export function applyFilamentEdits(changes) {
  Object.assign(S.edits.filament, changes);
  renderPickers();
  onChange("edits");
}

/** A filament setting as you'd slice with it now (your edit, else the preset, else OrcaSlicer's default). */
export function filamentValue(key) {
  return valueOf(S.detail.filament, S.edits.filament, key);
}

export function applyProcessEdits(changes) {
  Object.assign(S.edits.process, changes);
  renderPickers();
  processEditor?.render();
  onChange("edits");
}

/**
 * Clearer names for settings shown on their own (not in their named row) whose OrcaSlicer label is ambiguous: e.g.
 * two "Layer time" settings on the Cooling page, which OrcaSlicer only tells apart by the row each sits in.
 */
const CLEAR_LABELS = {
  bed_custom_model: "Bed model (STL, for the 3D view)",
  bed_custom_texture: "Bed texture (PNG, JPG or SVG, for the 3D view)",
  fan_cooling_layer_time: "Fan up below layer time",
  slow_down_layer_time: "Minimum layer time",
  fan_min_speed: "Min fan speed",
  fan_max_speed: "Max fan speed",
  tree_support_branch_distance_organic: "Tree support branch distance (organic)",
  tree_support_branch_diameter_organic: "Tree support branch diameter (organic)",
  tree_support_branch_angle_organic: "Tree support branch angle (organic)",
  filament_flush_temp_fast: "Flush temperature (fast purge)",
  input_shaping_freq_x: "Input shaping frequency X", input_shaping_freq_y: "Input shaping frequency Y",
  input_shaping_damp_x: "Input shaping damping X", input_shaping_damp_y: "Input shaping damping Y",
};
/** A setting's label on its own: a clearer name, or its row's name in front of its short label. */
// inside a row: the two "Layer time" boxes of the fan speed thresholds say which is which
const SUB_LABELS = {
  fan_cooling_layer_time: "Fan up below layer time",
  slow_down_layer_time: "Minimum layer time (slows down)",
};
export function standaloneLabel(k) {
  const o = S.catalog?.options?.[k] || {};
  if (CLEAR_LABELS[k]) return CLEAR_LABELS[k];
  const l = o.label || o.full_label || k;
  return o.line && o.line !== l ? `${o.line}: ${l}` : l;
}

export const settingLabel = (k) => S.catalog?.options?.[k]?.full_label || S.catalog?.options?.[k]?.label || k;

/* ================================================================ filament slots (multi-colour, like OrcaSlicer's filament list) */
// Slot 1 is the filament picked above; more slots make a multi-colour plate. Remembered per printer in this browser,
// and saved with projects. Parts, modifiers, colour painting and filament changes at a layer refer to slots 1, 2, ...

const SLOT_COLOURS = ["#2266FF", "#E23C3C", "#F2C12E", "#2FAE62", "#8A4FFF", "#FF8A00", "#1B1B1B", "#F5F5F5"];
const slotsKey = () => `filaments:${S.selected.machine || ""}`;
S.extraFilaments = [];
S.slot1Colour = null;

function loadSlots() {
  const v = store.get(slotsKey()) || {};
  S.extraFilaments = Array.isArray(v.extra) ? v.extra.filter((x) => x && x.preset) : [];
  S.slot1Colour = v.c1 || null;
}
function saveSlots() { store.set(slotsKey(), { extra: S.extraFilaments, c1: S.slot1Colour }); }
const colourOf = (v) => { const c = String(Array.isArray(v) ? v[0] : v || ""); return /^#[0-9a-f]{6}/i.test(c) ? c.slice(0, 7) : null; };

/** The filament slots: [{ preset, colour }], slot 1 first. */
export function filamentSlots() {
  const c1 = S.slot1Colour || colourOf(valueOf(S.detail.filament, S.edits.filament, "filament_colour")) || SLOT_COLOURS[0];
  return [{ preset: S.selected.filament, colour: c1 }, ...S.extraFilaments];
}

/** Replace the slots (opening a project). */
export function setFilamentSlots(list) {
  if (!Array.isArray(list) || !list.length) return;
  S.slot1Colour = colourOf(list[0].colour);
  S.extraFilaments = list.slice(1).map((f, i) => ({ preset: f.preset && S.lists.filament.some((r) => r.name === f.preset) ? f.preset : S.selected.filament,
    colour: colourOf(f.colour) || SLOT_COLOURS[(i + 1) % SLOT_COLOURS.length] }));
  saveSlots();
  renderSlots();
  onChange("filaments");
}

function renderSlots() {
  const el = $("fil-slots");
  if (!el) return;
  const slots = filamentSlots();
  el.innerHTML = (slots.length > 1 ? slots.map((f, i) => `<div class="fil-slot" data-i="${i}">
      <span class="fil-n">${i + 1}</span><input type="color" value="${esc(f.colour)}" data-colour="${i}" aria-label="Colour of filament ${i + 1}">
      ${i === 0 ? `<span class="muted small fil-same">the filament above</span>`
        : `<select data-preset="${i}" aria-label="Filament ${i + 1}">${optionList(S.lists.filament, f.preset)}</select><button class="btn icon" type="button" data-remove="${i}" aria-label="Remove filament ${i + 1}">✕</button>`}
    </div>`).join("") : "")
    + `<div class="fil-actions"><button class="link" type="button" id="fil-add">+ Add a filament${slots.length > 1 ? "" : " (multi-colour)"}</button>`
    + (slots.length > 1 ? `<button class="link" type="button" id="fil-flush">Purge volumes…</button>` : "") + `</div>`;
}

function wireSlots() {
  const el = $("fil-slots");
  el.addEventListener("click", (e) => {
    if (e.target.closest("#fil-add")) {
      if (S.extraFilaments.length >= 15) return;
      S.extraFilaments.push({ preset: S.selected.filament, colour: SLOT_COLOURS[(S.extraFilaments.length + 1) % SLOT_COLOURS.length] });
      saveSlots(); renderSlots(); onChange("filaments");
      return;
    }
    const rm = e.target.closest("[data-remove]");
    if (rm) {
      const i = Number(rm.dataset.remove);
      S.extraFilaments.splice(i - 1, 1);
      saveSlots(); renderSlots(); onChange("filaments", { removed: i + 1 });
    }
  });
  el.addEventListener("change", (e) => {
    const c = e.target.dataset.colour, pr = e.target.dataset.preset;
    if (c !== undefined) {
      const i = Number(c);
      if (i === 0) S.slot1Colour = e.target.value; else S.extraFilaments[i - 1].colour = e.target.value;
    } else if (pr !== undefined) S.extraFilaments[Number(pr) - 1].preset = e.target.value;
    else return;
    saveSlots(); onChange("filaments");
  });
}
