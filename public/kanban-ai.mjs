#!/usr/bin/env node
/**
 * Velumix Studio Kanban — Zero-Dependency Guardrailed AI Agent CLI (`kanban-ai.mjs` v2)
 * Lets any AI coding agent (Antigravity, Claude Code, Cursor, Codex) safely inspect,
 * create, modify, move, and delete cards & 3D assets on the live Google-authenticated
 * Velumix Studio Kanban (https://velumix.github.io/suncity-kanban/) via Firestore REST.
 *
 * Setup (one time after signing in via Google invite link):
 *   1. Open https://velumix.github.io/suncity-kanban/ and sign in with Google.
 *   2. Click "AI Agent Kit" in the top bar -> click "2. Copy .kanban-ai.json Token".
 *   3. Save it to `.kanban-ai.json` in the workspace root (or `~/.kanban-ai.json`)
 *      and ensure `.kanban-ai.json` is NEVER committed to Git.
 *   4. Run `node kanban-ai.mjs whoami` to verify your session & role.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const ALLOWED_STATUSES = [
  "Backlog",
  "Ready",
  "In Progress",
  "In Review / QA",
  "Done"
];

const ALLOWED_STAGES = [
  "Missing / Unbuilt",
  "Designed in Kanban",
  "Modeled on Disk",
  "Baked & QA Pass",
  "Imported in Studio",
  "Wired & Shipped"
];

const ALLOWED_PRIORITIES = [
  "P0 Critical",
  "P1 High",
  "P2 Medium",
  "P3 Low"
];

const ALLOWED_STATES = ["OPEN", "CLOSED"];

// Exact allowlists mirroring kanban/firestore.rules (minus owner-immutable createdBy/createdAt on updates)
const ALLOWED_ITEM_FIELDS = new Set([
  "id", "docId", "projectItemId", "repo", "number", "title", "body",
  "state", "url", "labels", "status", "priority", "area", "phase",
  "game", "assetStage", "coverRender",
  "updatedAt", "updatedBy", "updatedByName", "updatedByEmail", "updatedByPhoto",
  "assignee", "assigneeUid", "assigneeName", "assigneeEmail", "assigneePhoto",
  "order", "sortOrder", "position", "archived", "pinned", "isCustom",
  "source", "tags", "notes"
]);

const ALLOWED_ASSET_FIELDS = new Set([
  "id", "docId", "name", "game", "category", "stage", "priority",
  "targetPath", "diskPath", "notes", "renders", "designSpec",
  "url", "status",
  "updatedAt", "updatedBy", "updatedByName", "updatedByEmail", "updatedByPhoto",
  "order", "sortOrder", "position", "archived", "isCustom", "source", "tags"
]);

const EMAIL_RE = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/;
const ASSET_URL_RE = /^($|https:\/\/.*|http:\/\/.*|\/.*|assets\/.*|\.\.?\/.*)$/;

function printHelp() {
  console.log(`Velumix Studio Kanban AI CLI (kanban-ai.mjs v2.1)

AUTH, ROSTER & STATUS:
  whoami                                    Verify .kanban-ai.json session, UID, and live Firestore role
  list-members                              List authorized workspace teammates (names, emails, UIDs, roles)
  status                                    Summary of cards by column/assignee and 3D assets by stage

KANBAN CARDS (items):
  list-cards [--status S] [--assignee me|unassigned|<name>] [--game G] [--area A]
             [--phase P] [--priority P] [--search Q]
  get-card <numberOrId>                     Full card JSON + indexed checklist items
  create-card --title "..." [--assignee me|<name>] [--body "..." | --body-file <path>]
              [--status "Ready"] [--priority "P1 High"] [--area "Gameplay & Jobs"]
              [--phase "Vertical Slice"] [--game "Sun City RP"] [--asset-stage "N/A (Code/QA)"]
  claim-card <numberOrId> [--force]         Assign card to you AND move to "In Progress" (refuses to steal without --force)
  assign-card <numberOrId> <me|unassign|<member>>  Assign or unassign a card (resolves against live members)
  move-card <numberOrId> "<Status>"         Move card to: ${ALLOWED_STATUSES.join(" | ")}
  update-card <numberOrId> [--title "..."] [--status S] [--priority P] [--assignee me|unassign|<member>]
              [--area A] [--phase P] [--game G] [--asset-stage S] [--state OPEN|CLOSED]
              [--body "..." | --body-file <path> | --append-body "..."]
              [--notes "..."] [--check 0,2] [--uncheck 1]
  delete-card <numberOrId> --confirm        Permanently delete a card (dry-run without --confirm)

3D ASSETS & MIAMI BUILDING DESIGNS (assets):
  list-assets [--stage S] [--game G] [--category C] [--priority P] [--search Q] [--designs-only]
  list-designs [--stage S] [--phase P] [--search Q]
  get-asset <slugOrId>                      (alias: get-design)
  create-asset --name "..." [--id slug] [--game "Sun City RP"] [--category "Props & Street"]
               [--stage "Missing / Unbuilt"] [--priority "P1 High"]
               [--target-path "..."] [--disk-path "..."] [--notes "..."]
  update-asset <slugOrId> [--name "..."] [--stage S] [--priority P] [--category C]
               [--game G] [--notes "..." | --append-notes "..."]
               [--disk-path "..."] [--target-path "..."] [--spec-file <designSpec.json>]
               (alias: update-design)
  upsert-design --file <design-entry.json>  Schema-sanitized upsert for full blueprint JSON
  delete-asset <slugOrId> --confirm         Permanently delete an asset (alias: delete-design)

VALID ENUMS:
  Status:   ${ALLOWED_STATUSES.join(", ")}
  Stage:    ${ALLOWED_STAGES.join(", ")}
  Priority: ${ALLOWED_PRIORITIES.join(", ")}
`);
}

function canonicalEnum(value, allowed, label) {
  const raw = String(value || "").trim();
  const match = allowed.find((a) => a.toLowerCase() === raw.toLowerCase());
  if (!match) {
    throw new Error(`Invalid ${label} "${raw}". Allowed values: ${allowed.join(", ")}`);
  }
  return match;
}

function loadSessionConfig() {
  const envPath = process.env.KANBAN_AI_CONFIG;
  const candidates = [
    envPath,
    path.join(process.cwd(), ".kanban-ai.json"),
    path.join(os.homedir(), ".kanban-ai.json")
  ].filter(Boolean);

  for (const p of candidates) {
    if (fs.existsSync(p)) {
      const raw = fs.readFileSync(p, "utf8").replace(/^\uFEFF/, "");
      const cfg = JSON.parse(raw);
      if (cfg.apiKey && cfg.projectId && cfg.refreshToken) {
        return { ...cfg, _configPath: p };
      }
      throw new Error(`Invalid config at ${p}: must include apiKey, projectId, and refreshToken.`);
    }
  }
  throw new Error(
    "Missing .kanban-ai.json! Sign in at https://velumix.github.io/suncity-kanban/, click 'AI Agent Kit' in the top bar -> '2. Copy .kanban-ai.json Token', and save to '.kanban-ai.json' in your workspace root or home directory."
  );
}

function decodeJwtPayload(jwt) {
  try {
    const part = String(jwt || "").split(".")[1];
    if (!part) return {};
    const padded = part.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(part.length / 4) * 4, "=");
    return JSON.parse(Buffer.from(padded, "base64").toString("utf8"));
  } catch {
    return {};
  }
}

async function fetchIdToken(cfg) {
  const res = await fetch(`https://securetoken.googleapis.com/v1/token?key=${encodeURIComponent(cfg.apiKey)}`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: cfg.refreshToken
    })
  });
  const data = await res.json();
  if (!res.ok || !data.id_token) {
    throw new Error(`Firebase token exchange failed: ${data.error?.message || res.statusText}. Re-export .kanban-ai.json from 'AI Agent Kit' in the browser.`);
  }
  return data.id_token;
}

function fromFsValue(v) {
  if (!v || typeof v !== "object") return null;
  if ("nullValue" in v) return null;
  if ("booleanValue" in v) return Boolean(v.booleanValue);
  if ("integerValue" in v) return Number(v.integerValue);
  if ("doubleValue" in v) return Number(v.doubleValue);
  if ("stringValue" in v) return v.stringValue;
  if ("timestampValue" in v) return v.timestampValue;
  if ("arrayValue" in v) return (v.arrayValue.values || []).map(fromFsValue);
  if ("mapValue" in v) {
    const out = {};
    for (const [k, val] of Object.entries(v.mapValue.fields || {})) {
      out[k] = fromFsValue(val);
    }
    return out;
  }
  return null;
}

function toFsValue(val) {
  if (val === null || val === undefined) return { nullValue: null };
  if (typeof val === "boolean") return { booleanValue: val };
  if (typeof val === "number") {
    return Number.isInteger(val) ? { integerValue: String(val) } : { doubleValue: val };
  }
  if (typeof val === "string") return { stringValue: val };
  if (Array.isArray(val)) return { arrayValue: { values: val.map(toFsValue) } };
  if (typeof val === "object") {
    const fields = {};
    for (const [k, v] of Object.entries(val)) {
      if (v !== undefined) fields[k] = toFsValue(v);
    }
    return { mapValue: { fields } };
  }
  return { stringValue: String(val) };
}

function docToJs(docObj) {
  const out = {};
  for (const [k, v] of Object.entries(docObj.fields || {})) {
    out[k] = fromFsValue(v);
  }
  out._docId = docObj.name.split("/").pop();
  return out;
}

function baseUrl(cfg) {
  const ws = cfg.workspaceId || "velumix";
  return `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(cfg.projectId)}/databases/(default)/documents/workspaces/${encodeURIComponent(ws)}`;
}

async function getDocByPath(cfg, token, subcol, docId) {
  const url = `${baseUrl(cfg)}/${subcol}/${encodeURIComponent(docId)}`;
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  if (res.status === 404) return null;
  const body = await res.json();
  if (!res.ok) throw new Error(`Firestore GET ${subcol}/${docId} failed (${res.status}): ${body.error?.message || res.statusText}`);
  return docToJs(body);
}

async function listCollection(cfg, token, subcol) {
  const docs = [];
  let pageToken = "";
  do {
    const url = new URL(`${baseUrl(cfg)}/${subcol}`);
    url.searchParams.set("pageSize", "200");
    if (pageToken) url.searchParams.set("pageToken", pageToken);
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    const body = await res.json();
    if (!res.ok) throw new Error(`Firestore GET ${subcol} failed (${res.status}): ${body.error?.message || res.statusText}`);
    for (const d of body.documents || []) docs.push(docToJs(d));
    pageToken = body.nextPageToken || "";
  } while (pageToken);
  return docs;
}

async function patchDoc(cfg, token, subcol, docId, patchObj) {
  const url = new URL(`${baseUrl(cfg)}/${subcol}/${encodeURIComponent(docId)}`);
  const fields = {};
  for (const [k, v] of Object.entries(patchObj)) {
    url.searchParams.append("updateMask.fieldPaths", k);
    fields[k] = toFsValue(v);
  }
  const res = await fetch(url, {
    method: "PATCH",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ fields })
  });
  const body = await res.json();
  if (!res.ok) {
    throw new Error(`Firestore PATCH ${subcol}/${docId} failed (${res.status}): ${body.error?.message || res.statusText}`);
  }
  return docToJs(body);
}

async function deleteDocById(cfg, token, subcol, docId) {
  const url = `${baseUrl(cfg)}/${subcol}/${encodeURIComponent(docId)}`;
  const res = await fetch(url, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${token}` }
  });
  if (!res.ok) {
    let msg = res.statusText;
    try {
      const body = await res.json();
      msg = body.error?.message || msg;
    } catch { /* ignore */ }
    throw new Error(`Firestore DELETE ${subcol}/${docId} failed (${res.status}): ${msg}`);
  }
  return true;
}

function stampAudit(patch, cfg, jwtPayload) {
  patch.updatedAt = new Date().toISOString();
  const uid = jwtPayload?.user_id || jwtPayload?.sub;
  if (uid && typeof uid === "string" && uid.length <= 128) patch.updatedBy = uid;
  const email = jwtPayload?.email || cfg.email;
  if (email && EMAIL_RE.test(email)) patch.updatedByEmail = email;
  return patch;
}

function sanitizeFields(obj, allowSet) {
  const clean = {};
  const stripped = [];
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined) continue;
    if (allowSet.has(k)) {
      clean[k] = v;
    } else {
      stripped.push(k);
    }
  }
  return { clean, stripped };
}

function parseChecklist(body) {
  const out = [];
  const lines = String(body || "").split(/\r?\n/);
  let idx = 0;
  for (const line of lines) {
    const m = line.match(/^[ \t]*[-*]\s+\[([ xX])\]\s*(.*)$/);
    if (m) {
      out.push({ index: idx++, checked: m[1].toLowerCase() === "x", text: m[2] });
    }
  }
  return out;
}

function applyChecklistToggles(body, checkIndices, uncheckIndices) {
  const toCheck = new Set(checkIndices);
  const toUncheck = new Set(uncheckIndices);
  let idx = 0;
  return String(body || "").split(/\r?\n/).map((line) => {
    const m = line.match(/^([ \t]*[-*]\s+\[)([ xX])(\]\s*.*)$/);
    if (!m) return line;
    const cur = idx++;
    if (toCheck.has(cur)) return `${m[1]}x${m[3]}`;
    if (toUncheck.has(cur)) return `${m[1]} ${m[3]}`;
    return line;
  }).join("\n");
}

function parseIndexList(raw) {
  if (raw === undefined || raw === true) return [];
  return String(raw)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      const n = Number(s);
      if (!Number.isInteger(n) || n < 0) throw new Error(`Invalid checklist index "${s}" (must be a non-negative integer).`);
      return n;
    });
}

function readTextFileArg(filePath) {
  if (filePath === "-") {
    return fs.readFileSync(0, "utf8");
  }
  if (!fs.existsSync(filePath)) {
    throw new Error(`File not found: ${filePath}`);
  }
  return fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
}

function findCard(items, target) {
  const exact = items.find((i) => i._docId === target || i.id === target);
  if (exact) return exact;
  const byNum = items.filter((i) => String(i.number) === target);
  if (byNum.length === 1) return byNum[0];
  if (byNum.length > 1) {
    const ids = byNum.map((i) => `${i.id || i._docId} ("${i.title}")`).join("; ");
    throw new Error(`Ambiguous card number "${target}". Specify full ID: ${ids}`);
  }
  throw new Error(`Card not found: ${target}`);
}

function findAsset(assets, target) {
  const exact = assets.find((a) => a._docId === target || a.id === target || a.designSpec?.slug === target);
  if (exact) return exact;
  const ci = target.toLowerCase();
  const byCi = assets.filter(
    (a) =>
      String(a._docId || "").toLowerCase() === ci ||
      String(a.id || "").toLowerCase() === ci ||
      String(a.designSpec?.slug || "").toLowerCase() === ci ||
      String(a.name || "").toLowerCase() === ci
  );
  if (byCi.length === 1) return byCi[0];
  throw new Error(`Asset/design not found: ${target}`);
}

function slugify(str) {
  return String(str || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 80) || `asset_${Date.now()}`;
}

function buildAssigneePatch(member) {
  if (!member) {
    return {
      assignee: null,
      assigneeUid: null,
      assigneeName: null,
      assigneeEmail: null,
      assigneePhoto: null
    };
  }
  const email = member.email && EMAIL_RE.test(member.email) ? member.email : null;
  const name = (member.displayName || (email ? email.split("@")[0] : member.uid || "Member")).slice(0, 200);
  const photo = member.photoURL && /^https?:\/\//.test(member.photoURL) ? member.photoURL : null;
  return {
    assignee: name,
    assigneeUid: member.uid ? String(member.uid).slice(0, 128) : null,
    assigneeName: name,
    assigneeEmail: email,
    assigneePhoto: photo
  };
}

async function resolveAssigneePatch(cfg, token, jwt, rawTarget) {
  const q = String(rawTarget ?? "").trim();
  const ql = q.toLowerCase();
  if (!q || ql === "none" || ql === "unassign" || ql === "unassigned" || ql === "clear" || ql === "null") {
    return { member: null, patch: buildAssigneePatch(null) };
  }

  const members = await listCollection(cfg, token, "members");
  const myUid = jwt.user_id || jwt.sub || "";
  const myEmail = (jwt.email || cfg.email || "").toLowerCase();

  if (ql === "me" || ql === "self") {
    const found = members.find((m) => (m.uid || m._docId) === myUid || (myEmail && String(m.email || "").toLowerCase() === myEmail));
    const me = found || {
      uid: myUid,
      email: jwt.email || cfg.email || "",
      displayName: jwt.name || (myEmail ? myEmail.split("@")[0] : "Member"),
      photoURL: jwt.picture || ""
    };
    return { member: { ...me, uid: me.uid || me._docId || myUid }, patch: buildAssigneePatch({ ...me, uid: me.uid || me._docId || myUid }) };
  }

  const exact = members.find(
    (m) =>
      (m.uid || m._docId) === q ||
      String(m.email || "").toLowerCase() === ql ||
      String(m.displayName || "").toLowerCase() === ql
  );
  if (exact) {
    const normalized = { ...exact, uid: exact.uid || exact._docId };
    return { member: normalized, patch: buildAssigneePatch(normalized) };
  }

  const partial = members.filter(
    (m) =>
      String(m.displayName || "").toLowerCase().includes(ql) ||
      String(m.email || "").toLowerCase().includes(ql)
  );
  if (partial.length === 1) {
    const normalized = { ...partial[0], uid: partial[0].uid || partial[0]._docId };
    return { member: normalized, patch: buildAssigneePatch(normalized) };
  }

  const roster = members.map((m) => `${m.displayName || m.email} <${m.email || m._docId}> (${m.role})`).join(", ");
  if (partial.length > 1) {
    throw new Error(`Ambiguous assignee "${q}". Matches multiple members. Specify email or full name. Members: ${roster}`);
  }
  throw new Error(`Assignee "${q}" not found in workspace members. Use "me", "unassign", or one of: ${roster}`);
}

function cardAssignedToOther(card, myUid, myEmail) {
  const uid = card.assigneeUid || "";
  const email = String(card.assigneeEmail || "").toLowerCase();
  const name = card.assigneeName || card.assignee || "";
  if (!uid && !email && !name) return null;
  if (myUid && uid && uid === myUid) return null;
  if (myEmail && email && email === myEmail.toLowerCase()) return null;
  return name || email || uid;
}

function parseFlags(argv) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const eqIdx = a.indexOf("=");
      if (eqIdx > 2) {
        flags[a.slice(2, eqIdx)] = a.slice(eqIdx + 1);
      } else {
        const k = a.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("--")) {
          flags[k] = next;
          i++;
        } else {
          flags[k] = true;
        }
      }
    } else {
      pos.push(a);
    }
  }
  return { pos, flags };
}

async function main() {
  const [cmd = "help", ...rest] = process.argv.slice(2);
  if (cmd === "help" || cmd === "--help" || cmd === "-h") {
    printHelp();
    return;
  }

  const { pos, flags } = parseFlags(rest);
  if (flags.help) {
    printHelp();
    return;
  }

  const cfg = loadSessionConfig();
  const token = await fetchIdToken(cfg);
  const jwt = decodeJwtPayload(token);

  if (cmd === "whoami") {
    const uid = jwt.user_id || jwt.sub || "";
    const member = uid ? await getDocByPath(cfg, token, "members", uid) : null;
    const role = member?.role || (jwt.email === "c0deconnoiseur@gmail.com" ? "owner" : "none");
    const canEdit = role === "owner" || role === "editor";
    console.log(JSON.stringify({
      ok: true,
      configPath: cfg._configPath,
      projectId: cfg.projectId,
      workspace: cfg.workspaceId || "velumix",
      uid,
      email: jwt.email || cfg.email || "",
      emailVerified: Boolean(jwt.email_verified),
      liveRole: role,
      canRead: role !== "none",
      canEdit,
      canDelete: canEdit,
      canManageTeam: role === "owner"
    }, null, 2));
    return;
  }

  if (cmd === "list-members") {
    const myUid = jwt.user_id || jwt.sub || "";
    const members = await listCollection(cfg, token, "members");
    const rank = { owner: 0, editor: 1, viewer: 2 };
    members.sort((a, b) => (rank[a.role] ?? 9) - (rank[b.role] ?? 9));
    console.log(JSON.stringify(members.map((m) => ({
      uid: m.uid || m._docId,
      displayName: m.displayName || "",
      email: m.email || "",
      role: m.role || "viewer",
      isMe: (m.uid || m._docId) === myUid
    })), null, 2));
    return;
  }

  if (cmd === "status") {
    const [items, assets] = await Promise.all([
      listCollection(cfg, token, "items"),
      listCollection(cfg, token, "assets")
    ]);
    const byCol = {};
    const byAssignee = {};
    for (const i of items) {
      byCol[i.status] = (byCol[i.status] || 0) + 1;
      const who = i.assigneeName || i.assignee || i.assigneeEmail || "Unassigned";
      byAssignee[who] = (byAssignee[who] || 0) + 1;
    }
    const byStage = {};
    for (const a of assets) byStage[a.stage] = (byStage[a.stage] || 0) + 1;
    console.log(JSON.stringify({
      workspace: cfg.workspaceId || "velumix",
      signedInAs: jwt.email || cfg.email,
      totalCards: items.length,
      cardsByColumn: byCol,
      cardsByAssignee: byAssignee,
      totalAssets: assets.length,
      miamiDesignsCount: assets.filter((a) => a.designSpec).length,
      assetsByStage: byStage
    }, null, 2));
    return;
  }

  if (cmd === "list-cards") {
    let items = await listCollection(cfg, token, "items");
    items.sort((a, b) => (Number(a.number) || 0) - (Number(b.number) || 0));
    if (flags.status) {
      const targetStatus = canonicalEnum(flags.status, ALLOWED_STATUSES, "status");
      items = items.filter((i) => i.status === targetStatus);
    }
    if (flags.assignee) {
      const aq = String(flags.assignee).trim().toLowerCase();
      const myUid = jwt.user_id || jwt.sub || "";
      const myEmail = (jwt.email || cfg.email || "").toLowerCase();
      if (aq === "me" || aq === "self") {
        items = items.filter((i) =>
          (myUid && i.assigneeUid === myUid) ||
          (myEmail && String(i.assigneeEmail || "").toLowerCase() === myEmail)
        );
      } else if (aq === "unassigned" || aq === "none") {
        items = items.filter((i) => !i.assigneeUid && !i.assigneeName && !i.assignee && !i.assigneeEmail);
      } else {
        items = items.filter((i) =>
          `${i.assigneeName || ""} ${i.assignee || ""} ${i.assigneeEmail || ""} ${i.assigneeUid || ""}`.toLowerCase().includes(aq)
        );
      }
    }
    if (flags.game) items = items.filter((i) => (i.game || "").toLowerCase() === String(flags.game).toLowerCase());
    if (flags.area) items = items.filter((i) => (i.area || "").toLowerCase().includes(String(flags.area).toLowerCase()));
    if (flags.phase) items = items.filter((i) => (i.phase || "").toLowerCase().includes(String(flags.phase).toLowerCase()));
    if (flags.priority) {
      const targetPrio = canonicalEnum(flags.priority, ALLOWED_PRIORITIES, "priority");
      items = items.filter((i) => i.priority === targetPrio);
    }
    if (flags.search) {
      const q = String(flags.search).toLowerCase();
      items = items.filter((i) => `${i.id || ""} ${i.title || ""} ${i.body || ""} ${i.area || ""} ${i.assigneeName || ""} ${i.assigneeEmail || ""}`.toLowerCase().includes(q));
    }
    if (flags.limit) items = items.slice(0, Math.max(1, Number(flags.limit) || 50));
    console.log(JSON.stringify(items.map((i) => ({
      number: i.number,
      id: i.id || i._docId,
      docId: i._docId,
      status: i.status,
      priority: i.priority,
      assignee: i.assigneeName || i.assignee || null,
      assigneeEmail: i.assigneeEmail || null,
      area: i.area,
      phase: i.phase,
      game: i.game,
      assetStage: i.assetStage,
      title: i.title
    })), null, 2));
    return;
  }

  if (cmd === "assign-card") {
    const target = String(pos[0] || "").trim();
    const who = pos[1] ?? flags.to ?? flags.assignee;
    if (!target || who === undefined) {
      throw new Error('Usage: node kanban-ai.mjs assign-card <numberOrId> <me|unassign|nameOrEmailOrUid>');
    }
    const items = await listCollection(cfg, token, "items");
    const found = findCard(items, target);
    const resolved = await resolveAssigneePatch(cfg, token, jwt, who);
    const patch = stampAudit({ ...resolved.patch }, cfg, jwt);
    const { clean } = sanitizeFields(patch, ALLOWED_ITEM_FIELDS);
    const updated = await patchDoc(cfg, token, "items", found._docId, clean);
    console.log(JSON.stringify({
      ok: true,
      id: updated.id || updated._docId,
      docId: updated._docId,
      title: updated.title,
      status: updated.status,
      assignee: updated.assigneeName || updated.assignee || null,
      assigneeEmail: updated.assigneeEmail || null
    }, null, 2));
    return;
  }

  if (cmd === "claim-card") {
    const target = String(pos[0] || "").trim();
    if (!target) throw new Error("Usage: node kanban-ai.mjs claim-card <numberOrId> [--force]");
    const items = await listCollection(cfg, token, "items");
    const found = findCard(items, target);
    const myUid = jwt.user_id || jwt.sub || "";
    const myEmail = jwt.email || cfg.email || "";
    const otherOwner = cardAssignedToOther(found, myUid, myEmail);
    if (otherOwner && !flags.force) {
      console.log(JSON.stringify({
        ok: false,
        alreadyAssigned: true,
        id: found.id || found._docId,
        title: found.title,
        assignedTo: otherOwner,
        assigneeEmail: found.assigneeEmail || null,
        message: `Card is already assigned to ${otherOwner}. Coordinate with them before taking over, or re-run with --force.`
      }, null, 2));
      process.exit(2);
    }
    const resolved = await resolveAssigneePatch(cfg, token, jwt, "me");
    const patch = stampAudit({ ...resolved.patch, status: "In Progress" }, cfg, jwt);
    const { clean } = sanitizeFields(patch, ALLOWED_ITEM_FIELDS);
    const updated = await patchDoc(cfg, token, "items", found._docId, clean);
    console.log(JSON.stringify({
      ok: true,
      claimed: true,
      id: updated.id || updated._docId,
      docId: updated._docId,
      title: updated.title,
      status: updated.status,
      assignee: updated.assigneeName || updated.assignee || null,
      assigneeEmail: updated.assigneeEmail || null
    }, null, 2));
    return;
  }

  if (cmd === "get-card") {
    const target = String(pos[0] || "").trim();
    if (!target) throw new Error("Usage: node kanban-ai.mjs get-card <numberOrId>");
    const items = await listCollection(cfg, token, "items");
    const found = findCard(items, target);
    console.log(JSON.stringify({
      ...found,
      _checklist: parseChecklist(found.body)
    }, null, 2));
    return;
  }

  if (cmd === "move-card" || cmd === "update-card") {
    const target = String(pos[0] || "").trim();
    const statusArg = cmd === "move-card" ? (pos[1] || flags.status) : flags.status;
    if (!target) throw new Error(`Usage: node kanban-ai.mjs ${cmd} <numberOrId> [status]`);
    if (cmd === "move-card" && !statusArg) {
      throw new Error(`Usage: node kanban-ai.mjs move-card <numberOrId> "<Status>"\nValid statuses: ${ALLOWED_STATUSES.join(", ")}`);
    }

    const items = await listCollection(cfg, token, "items");
    const found = findCard(items, target);
    const patch = {};

    if (statusArg) patch.status = canonicalEnum(statusArg, ALLOWED_STATUSES, "status");
    if (flags.title !== undefined) {
      const t = String(flags.title).trim();
      if (!t || t.length > 500) throw new Error("Title must be 1..500 characters.");
      patch.title = t;
    }
    if (flags.priority) patch.priority = canonicalEnum(flags.priority, ALLOWED_PRIORITIES, "priority");
    if (flags.area !== undefined) patch.area = String(flags.area).trim();
    if (flags.phase !== undefined) patch.phase = String(flags.phase).trim();
    if (flags.game !== undefined) patch.game = String(flags.game).trim();
    if (flags["asset-stage"] !== undefined) patch.assetStage = String(flags["asset-stage"]).trim();
    if (flags.state !== undefined) patch.state = canonicalEnum(flags.state, ALLOWED_STATES, "state");
    if (flags.notes !== undefined) patch.notes = String(flags.notes);
    if (flags.assignee !== undefined) {
      const resolved = await resolveAssigneePatch(cfg, token, jwt, flags.assignee);
      Object.assign(patch, resolved.patch);
    }

    let nextBody = found.body || "";
    let bodyChanged = false;
    if (flags["body-file"]) {
      nextBody = readTextFileArg(String(flags["body-file"]));
      bodyChanged = true;
    } else if (flags.body !== undefined) {
      nextBody = String(flags.body);
      bodyChanged = true;
    }
    if (flags["append-body"] !== undefined) {
      const extra = String(flags["append-body"]);
      nextBody = nextBody ? `${nextBody.trimEnd()}\n${extra}` : extra;
      bodyChanged = true;
    }
    const checkIdx = parseIndexList(flags.check);
    const uncheckIdx = parseIndexList(flags.uncheck);
    if (checkIdx.length > 0 || uncheckIdx.length > 0) {
      nextBody = applyChecklistToggles(nextBody, checkIdx, uncheckIdx);
      bodyChanged = true;
    }
    if (bodyChanged) {
      if (nextBody.length > 50000) throw new Error("Card body exceeds 50,000 character limit.");
      patch.body = nextBody;
    }

    if (Object.keys(patch).length === 0) {
      throw new Error("No update fields provided. Pass --status, --title, --priority, --assignee, --area, --phase, --game, --asset-stage, --state, --body, --body-file, --append-body, --notes, --check, or --uncheck.");
    }

    stampAudit(patch, cfg, jwt);
    const { clean } = sanitizeFields(patch, ALLOWED_ITEM_FIELDS);
    const updated = await patchDoc(cfg, token, "items", found._docId, clean);
    console.log(JSON.stringify({
      ok: true,
      id: updated.id || updated._docId,
      docId: updated._docId,
      status: updated.status,
      priority: updated.priority,
      assignee: updated.assigneeName || updated.assignee || null,
      title: updated.title,
      updatedFields: Object.keys(clean)
    }, null, 2));
    return;
  }

  if (cmd === "create-card") {
    const title = String(flags.title || "").trim();
    if (!title || title.length > 500) {
      throw new Error('Usage: node kanban-ai.mjs create-card --title "..." [--body "..." | --body-file <path>] [--status "Ready"] [--priority "P1 High"] [--area "..."] [--game "Sun City RP"]');
    }
    const items = await listCollection(cfg, token, "items");
    const game = String(flags.game || "Sun City RP").trim();
    const repo = game.toLowerCase() === "dive" ? "velumix/Dive" : "velumix/SunCityRP";
    const repoItems = items.filter((i) => (i.repo || "velumix/SunCityRP") === repo);
    const baseMin = repo === "velumix/SunCityRP" ? 38 : 1;
    const nextNum = Math.max(baseMin, ...repoItems.map((i) => Number(i.number) || 0)) + 1;
    const docId = `${repo.replace(/\//g, "__")}#${nextNum}`;
    const bodyText = flags["body-file"] ? readTextFileArg(String(flags["body-file"])) : String(flags.body || "");
    if (bodyText.length > 50000) throw new Error("Card body exceeds 50,000 character limit.");

    const assigneeResolved = flags.assignee !== undefined
      ? await resolveAssigneePatch(cfg, token, jwt, flags.assignee)
      : null;

    const payload = stampAudit({
      id: `${repo}#${nextNum}`,
      repo,
      number: nextNum,
      title,
      body: bodyText,
      state: "OPEN",
      status: flags.status ? canonicalEnum(flags.status, ALLOWED_STATUSES, "status") : "Ready",
      priority: flags.priority ? canonicalEnum(flags.priority, ALLOWED_PRIORITIES, "priority") : "P1 High",
      area: String(flags.area || "Gameplay & Jobs").trim(),
      phase: String(flags.phase || "Vertical Slice").trim(),
      game,
      assetStage: String(flags["asset-stage"] || "N/A (Code/QA)").trim(),
      notes: flags.notes !== undefined ? String(flags.notes) : undefined,
      ...(assigneeResolved ? assigneeResolved.patch : {}),
      isCustom: true,
      source: "kanban-ai"
    }, cfg, jwt);

    const { clean } = sanitizeFields(payload, ALLOWED_ITEM_FIELDS);
    const created = await patchDoc(cfg, token, "items", docId, clean);
    console.log(JSON.stringify({
      ok: true,
      number: created.number,
      id: created.id,
      docId: created._docId,
      status: created.status,
      priority: created.priority,
      assignee: created.assigneeName || created.assignee || null,
      title: created.title
    }, null, 2));
    return;
  }

  if (cmd === "delete-card") {
    const target = String(pos[0] || "").trim();
    if (!target) throw new Error("Usage: node kanban-ai.mjs delete-card <numberOrId> --confirm");
    const items = await listCollection(cfg, token, "items");
    const found = findCard(items, target);
    if (!flags.confirm) {
      console.log(JSON.stringify({
        ok: false,
        dryRun: true,
        message: "Pass --confirm to permanently delete this card from Firestore.",
        target: {
          docId: found._docId,
          id: found.id || found._docId,
          number: found.number,
          status: found.status,
          title: found.title
        }
      }, null, 2));
      process.exit(2);
    }
    await deleteDocById(cfg, token, "items", found._docId);
    console.log(JSON.stringify({
      ok: true,
      deleted: true,
      docId: found._docId,
      id: found.id || found._docId,
      number: found.number,
      title: found.title
    }, null, 2));
    return;
  }

  if (cmd === "list-assets" || cmd === "list-designs") {
    let assets = await listCollection(cfg, token, "assets");
    assets.sort((a, b) => (Number(a.order) ?? 999) - (Number(b.order) ?? 999));
    if (cmd === "list-designs" || flags["designs-only"]) {
      assets = assets.filter((a) => a.designSpec);
    }
    if (flags.stage) {
      const st = canonicalEnum(flags.stage, ALLOWED_STAGES, "stage");
      assets = assets.filter((a) => a.stage === st);
    }
    if (flags.game) assets = assets.filter((a) => (a.game || "").toLowerCase() === String(flags.game).toLowerCase());
    if (flags.category) assets = assets.filter((a) => (a.category || "").toLowerCase().includes(String(flags.category).toLowerCase()));
    if (flags.priority) {
      const pr = canonicalEnum(flags.priority, ALLOWED_PRIORITIES, "priority");
      assets = assets.filter((a) => a.priority === pr);
    }
    if (flags.phase) assets = assets.filter((a) => (a.designSpec?.phase || "").toLowerCase().includes(String(flags.phase).toLowerCase()));
    if (flags.search) {
      const q = String(flags.search).toLowerCase();
      assets = assets.filter((a) => `${a.id || ""} ${a.name || ""} ${a.category || ""} ${a.notes || ""} ${a.designSpec?.slug || ""}`.toLowerCase().includes(q));
    }
    if (cmd === "list-designs") {
      console.log(JSON.stringify(assets, null, 2));
    } else {
      console.log(JSON.stringify(assets.map((a) => ({
        id: a.id || a._docId,
        docId: a._docId,
        slug: a.designSpec?.slug || null,
        name: a.name,
        game: a.game,
        category: a.category,
        stage: a.stage,
        priority: a.priority,
        hasDesignSpec: Boolean(a.designSpec),
        targetPath: a.targetPath || "",
        diskPath: a.diskPath || ""
      })), null, 2));
    }
    return;
  }

  if (cmd === "get-asset" || cmd === "get-design") {
    const target = String(pos[0] || "").trim();
    if (!target) throw new Error(`Usage: node kanban-ai.mjs ${cmd} <slugOrId>`);
    const assets = await listCollection(cfg, token, "assets");
    const found = findAsset(assets, target);
    console.log(JSON.stringify(found, null, 2));
    return;
  }

  if (cmd === "create-asset") {
    const name = String(flags.name || "").trim();
    if (!name || name.length > 300) {
      throw new Error('Usage: node kanban-ai.mjs create-asset --name "..." [--id slug] [--game "Sun City RP"] [--category "Props & Street"] [--stage "Missing / Unbuilt"] [--priority "P1 High"]');
    }
    const docId = String(flags.id || slugify(name)).trim();
    const existing = await getDocByPath(cfg, token, "assets", docId);
    if (existing) {
      throw new Error(`Asset "${docId}" already exists. Use update-asset or pass a unique --id.`);
    }
    const payload = stampAudit({
      id: docId,
      name,
      game: String(flags.game || "Sun City RP").trim(),
      category: String(flags.category || "Props & Street").trim(),
      stage: flags.stage ? canonicalEnum(flags.stage, ALLOWED_STAGES, "stage") : "Missing / Unbuilt",
      priority: flags.priority ? canonicalEnum(flags.priority, ALLOWED_PRIORITIES, "priority") : "P1 High",
      targetPath: String(flags["target-path"] || ""),
      diskPath: String(flags["disk-path"] || ""),
      notes: String(flags.notes || ""),
      renders: [],
      isCustom: true,
      source: "kanban-ai"
    }, cfg, jwt);
    const { clean } = sanitizeFields(payload, ALLOWED_ASSET_FIELDS);
    const created = await patchDoc(cfg, token, "assets", docId, clean);
    console.log(JSON.stringify({
      ok: true,
      id: created.id,
      docId: created._docId,
      name: created.name,
      stage: created.stage,
      priority: created.priority
    }, null, 2));
    return;
  }

  if (cmd === "update-asset" || cmd === "update-design") {
    const target = String(pos[0] || "").trim();
    if (!target) {
      throw new Error(`Usage: node kanban-ai.mjs ${cmd} <slugOrId> [--name "..."] [--stage "..."] [--priority "..."] [--category "..."] [--game "..."] [--notes "..." | --append-notes "..."] [--disk-path "..."] [--target-path "..."] [--spec-file <json>]`);
    }
    const assets = await listCollection(cfg, token, "assets");
    const found = findAsset(assets, target);
    const patch = {};

    if (flags.name !== undefined) {
      const n = String(flags.name).trim();
      if (!n || n.length > 300) throw new Error("Asset name must be 1..300 characters.");
      patch.name = n;
    }
    if (flags.stage) patch.stage = canonicalEnum(flags.stage, ALLOWED_STAGES, "stage");
    if (flags.priority) patch.priority = canonicalEnum(flags.priority, ALLOWED_PRIORITIES, "priority");
    if (flags.category !== undefined) patch.category = String(flags.category).trim();
    if (flags.game !== undefined) patch.game = String(flags.game).trim();
    if (flags["disk-path"] !== undefined) patch.diskPath = String(flags["disk-path"]);
    if (flags["target-path"] !== undefined) patch.targetPath = String(flags["target-path"]);
    if (flags.notes !== undefined) {
      patch.notes = String(flags.notes);
    } else if (flags["append-notes"] !== undefined) {
      const extra = String(flags["append-notes"]);
      patch.notes = found.notes ? `${found.notes.trimEnd()}\n${extra}` : extra;
    }
    if (flags["spec-file"]) {
      const specObj = JSON.parse(readTextFileArg(String(flags["spec-file"])));
      if (!specObj || typeof specObj !== "object" || Array.isArray(specObj)) {
        throw new Error("--spec-file must contain a JSON object for designSpec.");
      }
      if (Object.keys(specObj).length > 40) {
        throw new Error("designSpec cannot exceed 40 top-level keys (Firestore rule limit).");
      }
      patch.designSpec = specObj;
    }

    if (Object.keys(patch).length === 0) {
      throw new Error("No update fields provided. Pass --name, --stage, --priority, --category, --game, --notes, --append-notes, --disk-path, --target-path, or --spec-file.");
    }

    stampAudit(patch, cfg, jwt);
    const { clean } = sanitizeFields(patch, ALLOWED_ASSET_FIELDS);
    const updated = await patchDoc(cfg, token, "assets", found._docId, clean);
    console.log(JSON.stringify({
      ok: true,
      id: updated.id,
      docId: updated._docId,
      slug: updated.designSpec?.slug || null,
      stage: updated.stage,
      name: updated.name,
      updatedFields: Object.keys(clean)
    }, null, 2));
    return;
  }

  if (cmd === "upsert-design") {
    const fileArg = String(flags.file || pos[0] || "").trim();
    if (!fileArg) {
      throw new Error("Usage: node kanban-ai.mjs upsert-design --file <design-entry.json>");
    }
    const entry = JSON.parse(readTextFileArg(fileArg));
    const docId = String(entry.id || entry.designSpec?.slug || "").trim();
    if (!docId || !entry.name) {
      throw new Error("Design JSON must include at least 'id' (or 'designSpec.slug') and 'name'.");
    }
    if (entry.url && !ASSET_URL_RE.test(String(entry.url))) {
      throw new Error(`Invalid url "${entry.url}". Must start with https://, http://, /, ./, or assets/.`);
    }
    if (entry.designSpec && Object.keys(entry.designSpec).length > 40) {
      throw new Error("designSpec exceeds 40 top-level keys (Firestore rule limit).");
    }

    const rawPayload = stampAudit({
      ...entry,
      id: docId,
      stage: canonicalEnum(entry.stage || "Designed in Kanban", ALLOWED_STAGES, "stage"),
      game: String(entry.game || "Sun City RP"),
      category: String(entry.category || "Miami Architecture"),
      priority: canonicalEnum(entry.priority || "P1 High", ALLOWED_PRIORITIES, "priority")
    }, cfg, jwt);

    const { clean, stripped } = sanitizeFields(rawPayload, ALLOWED_ASSET_FIELDS);
    const saved = await patchDoc(cfg, token, "assets", docId, clean);
    console.log(JSON.stringify({
      ok: true,
      id: saved.id,
      docId: saved._docId,
      stage: saved.stage,
      name: saved.name,
      strippedDisallowedFields: stripped
    }, null, 2));
    return;
  }

  if (cmd === "delete-asset" || cmd === "delete-design") {
    const target = String(pos[0] || "").trim();
    if (!target) throw new Error(`Usage: node kanban-ai.mjs ${cmd} <slugOrId> --confirm`);
    const assets = await listCollection(cfg, token, "assets");
    const found = findAsset(assets, target);
    if (!flags.confirm) {
      console.log(JSON.stringify({
        ok: false,
        dryRun: true,
        message: "Pass --confirm to permanently delete this asset/design from Firestore.",
        target: {
          docId: found._docId,
          id: found.id || found._docId,
          slug: found.designSpec?.slug || null,
          stage: found.stage,
          name: found.name
        }
      }, null, 2));
      process.exit(2);
    }
    await deleteDocById(cfg, token, "assets", found._docId);
    console.log(JSON.stringify({
      ok: true,
      deleted: true,
      docId: found._docId,
      id: found.id || found._docId,
      name: found.name
    }, null, 2));
    return;
  }

  throw new Error(`Unknown command '${cmd}'. Run 'node kanban-ai.mjs help' for usage.`);
}

main().catch((err) => {
  console.error(`[kanban-ai] ERROR: ${err.message}`);
  process.exit(1);
});
