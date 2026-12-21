import crypto from "crypto";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import cookieParser from "cookie-parser";
import express from "express";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const HOST = "0.0.0.0";
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "EXL";
const AUTO_JOIN_CLAN_ID = process.env.AUTO_JOIN_CLAN_ID || "";

const TEMPLATES_DIR = path.join(__dirname, "templates");
const ASSETS_DIR = path.join(__dirname, "assets");
const TEAMS_DIR = path.join(__dirname, "teams");

const ACCOUNTS_FILE = path.join(__dirname, "accounts.json");
const TOKEN_CACHE_FILE = path.join(__dirname, "token_cache.json");
const CLAN_HISTORY_FILE = path.join(__dirname, "clan_history.json");
const USERS_FILE = path.join(__dirname, "users.json");
const COUPONS_FILE = path.join(__dirname, "coupons.json");
const NOTICES_FILE = path.join(__dirname, "notices.json");
const GLORY_FILE = path.join(__dirname, "glory.json");

// ==================== HELPERS ====================
function readJsonSafe(filePath, fallback) {
  try {
    if (fs.existsSync(filePath)) {
      const raw = fs.readFileSync(filePath, "utf8");
      return JSON.parse(raw);
    }
  } catch (err) {
    console.warn(`[EXL] Failed to read ${path.basename(filePath)}:`, err.message);
  }
  return fallback;
}

function writeJsonSafe(filePath, data) {
  try {
    const tmp = `${filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
    fs.renameSync(tmp, filePath);
  } catch (err) {
    console.warn(`[EXL] Failed to write ${path.basename(filePath)}:`, err.message);
  }
}

function hashPassword(pw) {
  return crypto.createHash("sha256").update(String(pw)).digest("hex");
}

function makeSessionToken() {
  return crypto.randomBytes(24).toString("base64url");
}

function nowSec() {
  return Date.now() / 1000;
}

function formatTime(date = new Date()) {
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  const ss = String(date.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

function formatHHMM(date = new Date()) {
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

function resolveWeeklyBaseline(ch, curT, curW) {
  if (!ch || typeof ch !== "object") return 0;
  if (ch.weekly_baseline_locked) {
    const initW = Number(ch.initial_weekly_glory || 0);
    if (initW > 0) return initW;
  }
  if (ch.initial_weekly_glory != null && Number(ch.initial_weekly_glory) > 0) {
    return Number(ch.initial_weekly_glory);
  }
  const initT = Number(ch.initial_total_glory || 0);
  if (curW <= 0) return 0;
  if (curT > 0 && curT === curW && initT > 0 && initT <= curW) return initT;
  if (initT > 0 && curT >= initT) {
    const derived = curW - (curT - initT);
    if (derived > 0) return derived;
  }
  const nz = (Array.isArray(ch.history) ? ch.history : [])
    .map((p) => Number(p?.weekly_glory || 0))
    .filter((v) => v > 0);
  if (nz.length > 0 && nz[0] < curW) return nz[0];
  return 0;
}

// ==================== IN-MEMORY STATE (loaded from imported JSON) ====================
const sessions = new Map();

const engineSettings = {
  max_concurrent_matches: 12,
  match_idle_timeout: 30.0,
  match_search_timeout: 90.0,
  token_cache_ttl: 21600,
  new_match_delay: 2.0,
};

let users = readJsonSafe(USERS_FILE, {});
if (!users || typeof users !== "object") users = {};
{
  const adminHash = hashPassword(ADMIN_PASSWORD);
  if (!users.admin || users.admin.password !== adminHash) {
    users.admin = {
      password: adminHash,
      is_admin: true,
      credits: users.admin?.credits ?? 999999,
      guilds: Array.isArray(users.admin?.guilds) ? users.admin.guilds : [],
      created: users.admin?.created ?? nowSec(),
    };
    writeJsonSafe(USERS_FILE, users);
  }
}

let coupons = readJsonSafe(COUPONS_FILE, {
  "EXL-PRO-GLORY": { credits: 500, created: nowSec(), used_by: null },
  "EXL-WELCOME": { credits: 50, created: nowSec(), used_by: null },
});
if (!coupons || typeof coupons !== "object") coupons = {};

let notices = readJsonSafe(NOTICES_FILE, []);
if (!Array.isArray(notices)) notices = [];

let clanHistory = readJsonSafe(CLAN_HISTORY_FILE, {});
if (!clanHistory || typeof clanHistory !== "object") clanHistory = {};

const tokenCache = readJsonSafe(TOKEN_CACHE_FILE, {});
const rawAccounts = readJsonSafe(ACCOUNTS_FILE, []);
const gloryData = readJsonSafe(GLORY_FILE, { total: 0 });

const botState = {
  accounts: new Map(), // key: game account_id or auth uid
  authToGameId: new Map(),
  gameToAuthId: new Map(),
  paused: new Set(),
  logs: [],
  totalMatches: 0,
  matchesStarted: 0,
  totalExpGained: 0,
  creating: false,
  createProgress: [],
  createMeta: {
    active: false,
    step: 0,
    done: 0,
    total: 4,
    region: "BD",
    clan_id: "",
    started_at: 0,
    stage_text: "Idle",
  },
  startTime: nowSec(),
  teams: new Map(), // group_id -> team object
  log(msg, level = "info") {
    const entry = {
      t: nowSec(),
      time: formatTime(),
      message: String(msg),
      level: String(level || "info").toLowerCase(),
    };
    this.logs.push(entry);
    if (this.logs.length > 600) {
      this.logs = this.logs.slice(-600);
    }
  },
  resolveUid(uid) {
    const s = String(uid || "").trim();
    if (!s) return "";
    if (this.accounts.has(s)) return s;
    const mapped = this.authToGameId.get(s);
    if (mapped && this.accounts.has(mapped)) return mapped;
    const mapped2 = this.gameToAuthId.get(s);
    if (mapped2 && this.accounts.has(mapped2)) return mapped2;
    return mapped || s;
  },
  getAccount(uid) {
    const key = this.resolveUid(uid);
    return this.accounts.get(key) || null;
  },
  isPaused(uid) {
    const s = String(uid || "").trim();
    const resolved = this.resolveUid(s);
    const auth = this.gameToAuthId.get(resolved) || "";
    return this.paused.has(s) || this.paused.has(resolved) || (auth ? this.paused.has(auth) : false);
  },
  togglePause(uid, forceState = undefined) {
    const s = String(uid || "").trim();
    const resolved = this.resolveUid(s);
    const auth = this.gameToAuthId.get(resolved) || s;
    const next = typeof forceState === "boolean" ? forceState : !this.isPaused(s);
    for (const k of new Set([s, resolved, auth].filter(Boolean))) {
      if (next) this.paused.add(k);
      else this.paused.delete(k);
    }
    const acc = this.accounts.get(resolved);
    if (acc) {
      acc.is_paused = next;
      acc.status = next ? "PAUSED" : "ONLINE";
      acc.active_matches = next ? 0 : acc.active_matches;
    }
    return next;
  },
  updateStatus(uid, status, activeMatches = 0) {
    const resolved = this.resolveUid(uid);
    const acc = this.accounts.get(resolved);
    if (acc) {
      acc.status = status;
      acc.active_matches = activeMatches;
      acc.is_paused = status === "PAUSED";
    }
  },
};

function loadInitialData() {
  // Determine default clan ID from imported clan_history.json or env
  const knownClanIds = Object.keys(clanHistory);
  const defaultClanId = AUTO_JOIN_CLAN_ID || knownClanIds[0] || "3108209724";

  // Load any persisted teams/group_*.json files if present
  if (fs.existsSync(TEAMS_DIR)) {
    for (const f of fs.readdirSync(TEAMS_DIR)) {
      if (f.startsWith("group_") && f.endsWith(".json")) {
        const d = readJsonSafe(path.join(TEAMS_DIR, f), null);
        if (d && Array.isArray(d.accounts) && d.accounts.length > 0) {
          const gid = String(d.group_id || d.clan_id || f.replace(/^group_|\.json$/g, ""));
          botState.teams.set(gid, {
            ...d,
            group_id: gid,
            clan_id: String(d.clan_id || defaultClanId),
            region: String(d.region || "BD").toUpperCase(),
            created_at: Number(d.created_at || nowSec()),
          });
        }
      }
    }
  }

  // Hydrate botState.accounts from accounts.json
  const importedAccounts = Array.isArray(rawAccounts) ? rawAccounts : [];
  const defaultTeamAccounts = [];
  for (const a of importedAccounts) {
    if (!a || typeof a !== "object") continue;
    const authUid = String(a.uid || "").trim();
    const gameId = String(a.account_id || authUid).trim();
    if (!gameId) continue;

    if (authUid && gameId) {
      botState.authToGameId.set(authUid, gameId);
      botState.gameToAuthId.set(gameId, authUid);
    }

    const region = String(a.region || "BD").toUpperCase();
    const clanId = String(a.clan_id || defaultClanId);
    const liveEntry = {
      uid: gameId,
      auth_uid: authUid || gameId,
      account_id: gameId,
      nickname: String(a.name || a.nickname || `EXL_${gameId.slice(-4)}`),
      region,
      clan_id: clanId,
      status: "PAUSED",
      is_paused: true,
      level: Number(a.level || 2),
      exp: Number(a.exp || 48),
      gained_exp: 0,
      clan_glory: 0,
      matches_played: 0,
      matches: 0,
      active_matches: 0,
      last_match_time: "Standby",
      token: "",
      updated_at: nowSec(),
    };
    botState.accounts.set(gameId, liveEntry);
    botState.paused.add(gameId);
    if (authUid) botState.paused.add(authUid);

    defaultTeamAccounts.push({
      uid: authUid || gameId,
      account_id: gameId,
      nickname: liveEntry.nickname,
      region,
      level: liveEntry.level,
      exp: liveEntry.exp,
      password: String(a.password || ""),
      jwt_token: String(a.jwt_token || ""),
    });
  }

  // Also hydrate any accounts inside team files that weren't in accounts.json
  for (const team of botState.teams.values()) {
    for (const a of team.accounts || []) {
      const authUid = String(a.uid || "").trim();
      const gameId = String(a.account_id || authUid).trim();
      if (!gameId || botState.accounts.has(gameId)) continue;
      if (authUid && gameId) {
        botState.authToGameId.set(authUid, gameId);
        botState.gameToAuthId.set(gameId, authUid);
      }
      botState.accounts.set(gameId, {
        uid: gameId,
        auth_uid: authUid || gameId,
        account_id: gameId,
        nickname: String(a.nickname || a.name || `EXL_${gameId.slice(-4)}`),
        region: String(team.region || "BD").toUpperCase(),
        clan_id: String(team.clan_id || defaultClanId),
        status: "PAUSED",
        is_paused: true,
        level: Number(a.level || 2),
        exp: Number(a.exp || 48),
        gained_exp: 0,
        clan_glory: 0,
        matches_played: 0,
        matches: 0,
        active_matches: 0,
        last_match_time: "Standby",
        token: "",
        updated_at: nowSec(),
      });
      botState.paused.add(gameId);
      if (authUid) botState.paused.add(authUid);
    }
  }

  // If no team files exist yet, build an in-memory squad from imported accounts.json
  if (botState.teams.size === 0 && defaultTeamAccounts.length > 0) {
    botState.teams.set(defaultClanId, {
      group_id: defaultClanId,
      clan_id: defaultClanId,
      region: defaultTeamAccounts[0].region || "BD",
      created_at: nowSec(),
      accounts: defaultTeamAccounts,
      uids: defaultTeamAccounts.map((x) => x.uid),
      account_ids: defaultTeamAccounts.map((x) => x.account_id),
      count: defaultTeamAccounts.length,
    });
  }

  botState.log("EXL Glory web control center started on Node.js / Express", "success");
  botState.log(
    `Loaded ${botState.accounts.size} bot account(s), ${botState.teams.size} squad(s), and ${Object.keys(clanHistory).length} guild snapshot(s)`,
    "info"
  );
  botState.log(
    "Note: Raw UDP/TCP Free Fire match engine is stubbed in this HTTP-only Node.js runtime",
    "warning"
  );
}

loadInitialData();

function buildClanSummary(cid, defaultRegion = "BD") {
  const ch = clanHistory[cid] || {};
  const lastInfo = ch.last_info || {};
  const curT = Number(lastInfo.total_glory || 0);
  const curW = Number(lastInfo.weekly_glory || 0);
  const initT = Number(ch.initial_total_glory || curT || 0);
  const initW = resolveWeeklyBaseline(ch, curT, curW);
  const lockedW = Boolean(ch.weekly_baseline_locked);
  const history = Array.isArray(ch.history) ? ch.history.slice(-40) : [];

  return {
    ok: true,
    clan_id: cid,
    clan_name: String(lastInfo.clan_name || `Guild ${cid}`),
    level: Number(lastInfo.level || 1),
    slogan: String(lastInfo.slogan || ""),
    captain_uid: Number(lastInfo.captain_uid || 0),
    member_count: Number(lastInfo.member_count || 0),
    capacity: Number(lastInfo.capacity || 55),
    region: String(lastInfo.region || defaultRegion || "BD"),
    honor_points: Number(lastInfo.honor_points || 0),
    total_glory: curT,
    weekly_glory: curW,
    initial_total_glory: initT,
    initial_weekly_glory: initW,
    weekly_baseline_locked: lockedW,
    total_gained: initT > 0 ? Math.max(0, curT - initT) : 0,
    weekly_gained:
      lockedW || initW > 0 || (initT > 0 && curT >= initT) ? Math.max(0, curW - initW) : 0,
    history,
    member_glory: ch.member_glory || {},
    sync_ok: Boolean(ch.last_sync_ok),
    updated_at: Number(ch.last_sync_at || 0),
  };
}

function isSecureRequest(req) {
  const proto = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase();
  return Boolean(req.secure || proto === "https");
}

function getSessionToken(req) {
  const auth = String(req.headers.authorization || "");
  if (auth.toLowerCase().startsWith("bearer ")) {
    const bearer = auth.slice(7).trim();
    if (bearer) return bearer;
  }
  return req.cookies?.session || "";
}

function setSessionCookie(req, res, token, maxAgeMs) {
  const secure = isSecureRequest(req);
  const opts = {
    maxAge: maxAgeMs,
    httpOnly: true,
    path: "/",
    sameSite: secure ? "none" : "lax",
    secure,
  };
  if (secure) opts.partitioned = true;
  res.cookie("session", token, opts);
}

function clearSessionCookie(req, res) {
  const secure = isSecureRequest(req);
  const opts = {
    httpOnly: true,
    path: "/",
    sameSite: secure ? "none" : "lax",
    secure,
  };
  if (secure) opts.partitioned = true;
  res.clearCookie("session", opts);
}

function getCurrentUser(req) {
  const token = getSessionToken(req);
  if (!token || !sessions.has(token)) return null;
  return sessions.get(token);
}

function requireAuth(req, res) {
  const s = getCurrentUser(req);
  if (!s) {
    res.json({ ok: false, error: "Not logged in" });
    return null;
  }
  return s;
}

function requireAdmin(req, res) {
  const s = getCurrentUser(req);
  if (!s || !s.is_admin) {
    res.json({ ok: false, error: "Unauthorized" });
    return null;
  }
  return s;
}

function isOnlineStatus(status) {
  const st = String(status || "").toUpperCase();
  return ["ONLINE", "IN_MATCH", "SEARCHING", "IN_TEAM", "JOINING", "CONNECTING"].some((k) =>
    st.includes(k)
  );
}

function buildEnrichedTeams() {
  const now = nowSec();
  const enriched = [];
  for (const team of botState.teams.values()) {
    const cid = String(team.clan_id || "");
    const reg = String(team.region || "BD").toUpperCase();
    const cSummary = buildClanSummary(cid, reg);
    const chRec = clanHistory[cid] || {};
    const memberGloryMap = chRec.member_glory || {};
    const initMemberGloryMap = chRec.initial_member_glory || {};

    const botsLive = [];
    const activeList = [];
    const playedList = [];
    let totalExpGained = 0;
    let groupMemberGlory = 0;
    let groupMemberGained = 0;
    let alive = 0;

    for (const a of team.accounts || []) {
      const auid = String(a.uid || "");
      const gid = String(a.account_id || auid);
      const live = botState.getAccount(auid) || botState.getAccount(gid) || {};
      const st = String(live.status || "PAUSED").toUpperCase();
      const paused = Boolean(live.is_paused || st === "PAUSED");
      const am = Number(live.active_matches || 0);
      const mp = Number(live.matches_played || live.matches || 0);
      const gx = Number(live.gained_exp || 0);
      const inGuild = Object.prototype.hasOwnProperty.call(memberGloryMap, gid) ||
        Object.prototype.hasOwnProperty.call(memberGloryMap, auid);
      const mg = Number(memberGloryMap[gid] || memberGloryMap[auid] || 0);
      const img = Number(initMemberGloryMap[gid] || initMemberGloryMap[auid] || 0);
      const mgGain = img > 0 ? Math.max(0, mg - img) : mg;

      groupMemberGlory += mg;
      groupMemberGained += mgGain;
      if (!paused && isOnlineStatus(st)) alive += 1;
      activeList.push(am);
      playedList.push(mp);
      totalExpGained += gx;

      botsLive.push({
        uid: String(live.uid || gid),
        auth_uid: auid,
        nickname: live.nickname || a.nickname || `EXL_${auid.slice(-4)}`,
        status: st,
        is_paused: paused,
        active_matches: am,
        matches_played: mp,
        level: Number(live.level || a.level || 2),
        exp: Number(live.exp || a.exp || 48),
        gained_exp: gx,
        clan_glory: mg,
        gained_glory: mgGain,
        in_guild: inGuild,
        last_match_time: live.last_match_time || "Standby",
      });
    }

    const activeMatches = activeList.length ? Math.max(...activeList) : 0;
    const matchesPlayed = playedList.length ? Math.max(...playedList) : 0;
    const matchedCnt = botsLive.filter((b) => b.in_guild).length;
    const squadGid = String(team.group_id || cid || "default");

    enriched.push({
      group_id: squadGid,
      clan_id: cid,
      region: reg,
      created_at: team.created_at || botState.startTime,
      count: (team.accounts || []).length,
      uids: (team.accounts || []).map((x) => String(x.uid || "")).filter(Boolean),
      account_ids: (team.accounts || []).map((x) => String(x.account_id || "")).filter(Boolean),
      clan_name: cSummary.clan_name,
      clan_info: cSummary,
      group_glory: groupMemberGlory,
      group_glory_gained: groupMemberGained,
      guild_members_matched: matchedCnt,
      bots_live: botsLive,
      alive_bots: alive,
      active_matches: activeMatches,
      matches_played: matchesPlayed,
      total_gained_exp: totalExpGained,
      uptime_seconds: Math.max(1, Math.floor(now - Math.max(Number(team.created_at || botState.startTime), botState.startTime))),
    });
  }
  return enriched;
}

function nextUniqueGroupId(clanId) {
  const base = String(clanId).trim();
  const hasBase = botState.teams.has(base);
  if (!hasBase) return base;
  let idx = 2;
  while (botState.teams.has(`${base}_${idx}`)) idx += 1;
  return `${base}_${idx}`;
}

function simulateSquadCreation(region, clanId, count, ownerUsername = "") {
  if (botState.creating) return false;
  const reg = String(region || "BD").toUpperCase();
  const cid = String(clanId || "").trim() || "3108209724";
  const cnt = Math.max(1, Math.min(4, Number(count || 4)));

  botState.creating = true;
  botState.createProgress = [`Starting EXL squad provisioning for guild ${cid} (${reg})...`];
  botState.createMeta = {
    active: true,
    step: 1,
    done: 0,
    total: cnt,
    region: reg,
    clan_id: cid,
    started_at: nowSec(),
    stage_text: "Provisioning squad slots...",
  };

  let i = 0;
  const createdAccounts = [];
  const timer = setInterval(() => {
    i += 1;
    const randSuffix = crypto.randomBytes(2).toString("hex").toUpperCase();
    const uid = String(8600000000 + Math.floor(Math.random() * 99999999));
    const gid = String(19500000000 + Math.floor(Math.random() * 99999999));
    const nickname = `EXL_${randSuffix}`;

    const liveAcc = {
      uid: gid,
      auth_uid: uid,
      account_id: gid,
      nickname,
      region: reg,
      clan_id: cid,
      status: "PAUSED",
      is_paused: true,
      level: 2,
      exp: 48,
      gained_exp: 0,
      clan_glory: 0,
      matches_played: 0,
      matches: 0,
      active_matches: 0,
      last_match_time: "Simulated",
      token: "",
      updated_at: nowSec(),
    };
    botState.accounts.set(gid, liveAcc);
    botState.authToGameId.set(uid, gid);
    botState.gameToAuthId.set(gid, uid);
    botState.paused.add(gid);
    botState.paused.add(uid);

    createdAccounts.push({
      uid,
      account_id: gid,
      nickname,
      region: reg,
      level: 2,
      exp: 48,
      password: "",
    });

    botState.createMeta.done = i;
    botState.createMeta.step = Math.min(4, i);
    botState.createMeta.stage_text = `Created ${i}/${cnt} squad slot(s)`;
    botState.createProgress.push(`[${i}/${cnt}] Prepared ${nickname} (${gid})`);

    if (i >= cnt) {
      clearInterval(timer);
      const groupId = nextUniqueGroupId(cid);
      botState.teams.set(groupId, {
        group_id: groupId,
        clan_id: cid,
        region: reg,
        created_at: nowSec(),
        owner: ownerUsername || undefined,
        accounts: createdAccounts,
        uids: createdAccounts.map((x) => x.uid),
        account_ids: createdAccounts.map((x) => x.account_id),
        count: createdAccounts.length,
      });

      if (!clanHistory[cid]) {
        clanHistory[cid] = {
          initial_total_glory: 0,
          initial_weekly_glory: 0,
          started_at: nowSec(),
          history: [],
          last_info: {
            clan_id: cid,
            clan_name: `Guild ${cid}`,
            level: 1,
            capacity: 55,
            member_count: cnt,
            region: reg,
            total_glory: 0,
            weekly_glory: 0,
          },
          last_sync_ok: false,
          last_sync_at: Math.floor(nowSec()),
          weekly_baseline_locked: false,
        };
      }

      botState.creating = false;
      botState.createMeta.active = false;
      botState.createMeta.stage_text = "Complete (UDP engine offline in Node runtime)";
      botState.createProgress.push(`Squad #${groupId} ready (${cnt} bots registered in standby mode).`);
      botState.log(
        `[SQUAD] Created squad #${groupId} for guild ${cid} (${cnt} bot entries, UDP engine stubbed)`,
        "info"
      );
    }
  }, 350);

  return true;
}

function restartTeamAccounts(team) {
  let affected = 0;
  for (const a of team.accounts || []) {
    const u = String(a.uid || a.account_id || "");
    if (!u) continue;
    const resolved = botState.resolveUid(u);
    botState.togglePause(resolved, false);
    botState.updateStatus(resolved, "ONLINE", 0);
    affected += 1;
  }
  botState.log(
    `[SQUAD] Restarted squad #${team.group_id || team.clan_id} (${affected} bots set to standby online; UDP loop unavailable)`,
    "info"
  );
  return affected;
}

function sanitizeAccountForPublic(acc) {
  const { token, password, jwt_token, access_token, aes_ak, iv_i, ...rest } = acc;
  return rest;
}

// ==================== EXPRESS APP ====================
const app = express();
app.set("trust proxy", 1);
app.disable("x-powered-by");
app.use(cookieParser());
app.use(express.json({ limit: "1mb" }));

// Handle malformed JSON cleanly
app.use((err, req, res, next) => {
  if (err && err.type === "entity.parse.failed") {
    return res.status(400).json({ ok: false, error: "Invalid JSON body" });
  }
  next(err);
});

// Static assets & favicon
const PUBLIC_DIR = path.join(__dirname, "public");
const FAVICON_FILE = path.join(__dirname, "favicon.ico");
if (fs.existsSync(PUBLIC_DIR)) {
  app.use(express.static(PUBLIC_DIR));
}
if (fs.existsSync(FAVICON_FILE)) {
  app.get("/favicon.ico", (_req, res) => res.sendFile(FAVICON_FILE));
}
if (fs.existsSync(ASSETS_DIR)) {
  app.use("/assets", express.static(ASSETS_DIR));
}

// ==================== HTML ROUTES ====================
function sendTemplate(res, filename, fallbackTitle) {
  const fp = path.join(TEMPLATES_DIR, filename);
  if (fs.existsSync(fp)) {
    return res.sendFile(fp);
  }
  return res.status(404).type("html").send(`<h1>${fallbackTitle}</h1><p>${filename} not found</p>`);
}

app.get("/", (_req, res) => sendTemplate(res, "login.html", "EXL GLORY LOGIN"));
app.get("/login", (_req, res) => sendTemplate(res, "login.html", "EXL GLORY LOGIN"));
app.get("/dashboard", (_req, res) => sendTemplate(res, "dashboard.html", "EXL GLORY DASHBOARD"));
app.get("/index", (_req, res) => sendTemplate(res, "index.html", "EXL CONTROL CENTER"));
app.get("/admin-panel", (_req, res) => sendTemplate(res, "admin.html", "EXL GLORY ADMIN"));
app.get("/admin-panel/", (_req, res) => sendTemplate(res, "admin.html", "EXL GLORY ADMIN"));

// ==================== CORE & BOT APIs ====================
app.get("/api/ping", (_req, res) => {
  res.json({ pong: true, app: "EXL BR RANK GLORY", version: "OB56" });
});

app.get("/api/stats", (_req, res) => {
  const accs = Array.from(botState.accounts.values());
  const online = accs.filter((a) => !a.is_paused && isOnlineStatus(a.status)).length;
  const activeMatches = accs.reduce((sum, a) => sum + Number(a.active_matches || 0), 0);
  const uptime = Math.max(1, Math.floor(nowSec() - botState.startTime));
  const uptimeH = Math.max(0.016, uptime / 3600.0);

  const clanIds = new Set();
  for (const t of botState.teams.values()) {
    if (t.clan_id) clanIds.add(String(t.clan_id));
  }
  for (const cid of Object.keys(clanHistory)) {
    clanIds.add(cid);
  }

  const clanSummaries = {};
  for (const cid of clanIds) {
    clanSummaries[cid] = buildClanSummary(cid);
  }

  const realWeeklyGlory = Object.values(clanSummaries).reduce(
    (sum, c) => sum + Number(c.weekly_glory || 0),
    0
  );
  const realWeeklyGained = Object.values(clanSummaries).reduce(
    (sum, c) => sum + Number(c.weekly_gained || 0),
    0
  );

  let realBotsGlory = 0;
  const enrichedAccs = accs.map((a) => {
    const cidA = String(a.clan_id || "");
    const uidA = String(a.uid || "");
    const auidA = String(a.auth_uid || "");
    const mgMap = clanHistory[cidA]?.member_glory || clanSummaries[cidA]?.member_glory || {};
    const bGlory = Number(mgMap[uidA] || mgMap[auidA] || a.clan_glory || 0);
    realBotsGlory += bGlory;
    return sanitizeAccountForPublic({ ...a, clan_glory: bGlory });
  });

  res.json({
    accounts: enrichedAccs,
    logs: botState.logs.slice(-150),
    total_accounts: enrichedAccs.length,
    total_online: online,
    total_matches: botState.totalMatches,
    total_matches_started: botState.matchesStarted,
    total_active_matches: activeMatches,
    total_gained_exp: botState.totalExpGained,
    total_glory: realWeeklyGlory > 0 ? realWeeklyGlory : realBotsGlory,
    real_weekly_glory: realWeeklyGlory,
    real_weekly_gained: realWeeklyGained,
    real_bots_glory: realBotsGlory,
    uptime,
    exp_per_hour: Math.floor(botState.totalExpGained / uptimeH),
    matches_per_hour: Math.floor(botState.matchesStarted / uptimeH),
    creating: botState.creating,
    create_meta: botState.createMeta,
    create_progress: botState.createProgress.slice(-30),
    team_size: Array.from(botState.teams.values()).reduce(
      (sum, t) => sum + (t.accounts?.length || 0),
      0
    ),
    max_concurrent_matches: engineSettings.max_concurrent_matches,
    clans: clanSummaries,
  });
});

app.get("/api/state", (_req, res) => {
  res.json({
    creating: botState.creating,
    create_meta: botState.createMeta,
    create_progress: botState.createProgress.slice(-40),
    accounts: Array.from(botState.accounts.values()).map(sanitizeAccountForPublic),
    team_groups: Array.from(botState.teams.keys()),
  });
});

app.get("/api/progress", (_req, res) => {
  res.json({
    creating: botState.creating,
    create_meta: botState.createMeta,
    create_progress: botState.createProgress.slice(-50),
  });
});

app.post("/api/logs/clear", (_req, res) => {
  botState.logs = [];
  res.json({ ok: true });
});

app.post("/api/create_team", (req, res) => {
  const region = String(req.body?.region || "BD").toUpperCase();
  const clanId = String(req.body?.clan_id || "").trim() || "3108209724";
  const count = Math.max(1, Math.min(4, Number(req.body?.count || 4)));
  if (botState.creating) {
    return res.json({ ok: false, error: "Creation already in progress" });
  }
  simulateSquadCreation(region, clanId, count);
  return res.json({ ok: true, msg: `Creating ${count} EXL bots for ${region}...` });
});

app.post("/api/account/add", (req, res) => {
  const uid = String(req.body?.uid || "").trim();
  const pwd = String(req.body?.password || "").trim();
  if (!uid || !pwd) {
    return res.json({ status: "error", error: "UID and password required" });
  }
  const region = String(req.body?.region || "BD").toUpperCase();
  const clanId = String(req.body?.clan_id || Object.keys(clanHistory)[0] || "3108209724");
  const entry = {
    uid,
    auth_uid: uid,
    account_id: uid,
    nickname: `EXL_${uid.slice(-4)}`,
    region,
    clan_id: clanId,
    status: "ONLINE",
    is_paused: false,
    level: 2,
    exp: 48,
    gained_exp: 0,
    clan_glory: 0,
    matches_played: 0,
    matches: 0,
    active_matches: 0,
    last_match_time: "Standby",
    updated_at: nowSec(),
  };
  botState.accounts.set(uid, entry);
  botState.paused.delete(uid);
  botState.log(`[ADD] Registered account ${uid} (live game worker unavailable in Node runtime)`, "info");
  res.json({ status: "ok" });
});

app.post("/api/account/delete", (req, res) => {
  const uid = String(req.body?.uid || "").trim();
  const authUid = String(req.body?.auth_uid || "").trim();
  const keys = new Set([
    uid,
    authUid,
    botState.gameToAuthId.get(uid),
    botState.authToGameId.get(uid),
  ]);
  for (const k of keys) {
    if (!k) continue;
    botState.accounts.delete(k);
    botState.paused.delete(k);
  }
  for (const [gid, team] of botState.teams.entries()) {
    if (!Array.isArray(team.accounts)) continue;
    const nextAccs = team.accounts.filter((a) => {
      const au = String(a.uid || "");
      const aid = String(a.account_id || "");
      return !keys.has(au) && !keys.has(aid);
    });
    if (nextAccs.length !== team.accounts.length) {
      if (nextAccs.length === 0) {
        botState.teams.delete(gid);
      } else {
        team.accounts = nextAccs;
        team.uids = nextAccs.map((x) => String(x.uid || "")).filter(Boolean);
        team.account_ids = nextAccs.map((x) => String(x.account_id || "")).filter(Boolean);
        team.count = nextAccs.length;
      }
    }
  }
  botState.log(`[DELETE] Removed account ${uid || authUid}`, "warning");
  res.json({ status: "ok" });
});

app.post("/api/account/refresh", (req, res) => {
  const uid = String(req.body?.uid || "").trim();
  const resolved = botState.resolveUid(uid);
  const acc = botState.accounts.get(resolved);
  if (acc) {
    acc.updated_at = nowSec();
  }
  botState.log(`[REFRESH] Refreshed cached profile for ${resolved || uid}`, "info");
  res.json({ status: "ok" });
});

app.post("/api/account/pause", (req, res) => {
  const uid = String(req.body?.uid || "").trim();
  const newState = botState.togglePause(uid);
  botState.log(`[BOT] ${uid} -> ${newState ? "PAUSED" : "ONLINE"}`, "info");
  res.json({ status: "ok", is_paused: newState });
});

app.post("/api/account/pause_all", (_req, res) => {
  const keys = Array.from(botState.accounts.keys());
  const allPaused = keys.length > 0 && keys.every((u) => botState.isPaused(u));
  const next = !allPaused;
  for (const u of keys) {
    botState.togglePause(u, next);
  }
  botState.log(`[BOT] Pause all -> ${next ? "PAUSED" : "RESUMED"} (${keys.length} bots)`, "info");
  res.json({ status: "ok", all_paused: next });
});

app.post("/api/account/restart", (req, res) => {
  const uid = String(req.body?.uid || "").trim();
  if (!uid) return res.json({ ok: false, error: "UID required" });
  const resolved = botState.resolveUid(uid);
  const acc = botState.accounts.get(resolved);
  if (!acc) return res.json({ ok: false, error: "Account not found" });
  botState.togglePause(resolved, false);
  botState.updateStatus(resolved, "ONLINE", 0);
  botState.log(`[RESTART] Restarted bot worker state for UID ${resolved}`, "info");
  res.json({ ok: true, message: `Worker restarted for ${resolved}` });
});

app.get("/api/teams", (_req, res) => {
  res.json({
    ok: true,
    teams: buildEnrichedTeams(),
    max_concurrent_matches: engineSettings.max_concurrent_matches,
  });
});

app.post("/api/team/action", (req, res) => {
  const groupId = String(req.body?.group_id || "").trim();
  const clanId = String(req.body?.clan_id || "").trim();
  const action = String(req.body?.action || "").trim().toLowerCase();
  if (!["pause", "resume", "toggle_pause", "restart"].includes(action)) {
    return res.json({ ok: false, error: "Invalid action" });
  }
  const targets = [];
  for (const t of botState.teams.values()) {
    const tgid = String(t.group_id || t.clan_id || "");
    const tcid = String(t.clan_id || "");
    if (groupId && tgid === groupId) targets.push(t);
    else if (!groupId && clanId && tcid === clanId) targets.push(t);
  }
  if (targets.length === 0) {
    return res.json({ ok: false, error: "Squad not found" });
  }

  let affected = 0;
  for (const t of targets) {
    const accs = t.accounts || [];
    if (action === "pause" || action === "resume" || action === "toggle_pause") {
      let nextState = action === "pause";
      if (action === "toggle_pause") {
        const allPaused = accs.length > 0 && accs.every((a) => botState.isPaused(a.uid || a.account_id));
        nextState = !allPaused;
      }
      for (const a of accs) {
        const u = String(a.uid || a.account_id || "");
        if (u) {
          botState.togglePause(u, nextState);
          affected += 1;
        }
      }
      botState.log(
        `[SQUAD] Squad #${t.group_id || t.clan_id} -> ${nextState ? "PAUSED" : "RESUMED"}`,
        "info"
      );
    } else if (action === "restart") {
      affected += restartTeamAccounts(t);
    }
  }
  res.json({ ok: true, affected });
});

app.post("/api/team/delete", (req, res) => {
  const groupId = String(req.body?.group_id || "").trim();
  const clanId = String(req.body?.clan_id || "").trim();
  if (!groupId && !clanId) {
    return res.json({ ok: false, error: "group_id or clan_id required" });
  }
  const toDelete = [];
  for (const [k, t] of botState.teams.entries()) {
    const tgid = String(t.group_id || t.clan_id || "");
    const tcid = String(t.clan_id || "");
    if (groupId && tgid === groupId) toDelete.push(k);
    else if (!groupId && clanId && tcid === clanId) toDelete.push(k);
  }
  for (const k of toDelete) {
    const t = botState.teams.get(k);
    for (const a of t?.accounts || []) {
      const u = String(a.uid || "");
      const aid = String(a.account_id || "");
      if (u) botState.accounts.delete(u);
      if (aid) botState.accounts.delete(aid);
    }
    botState.teams.delete(k);
  }
  botState.log(`[SQUAD] Deleted ${toDelete.length} squad(s)`, "warning");
  res.json({ ok: true, deleted: toDelete.length });
});

app.get("/api/clan/info", (req, res) => {
  const clanId = String(req.query?.clan_id || "").trim();
  const region = String(req.query?.region || "BD").trim() || "BD";
  if (!clanId || !/^\d+$/.test(clanId)) {
    return res.json({ ok: false, clan_id: clanId, clan_name: `Guild ${clanId}` });
  }
  res.json(buildClanSummary(clanId, region));
});

app.post("/api/clan/reset_baseline", (req, res) => {
  const s = getCurrentUser(req);
  if (!s) return res.json({ ok: false, error: "Unauthorized" });
  const cid = String(req.body?.clan_id || "").trim();
  const region = String(req.body?.region || "BD").trim() || "BD";
  if (!cid || !/^\d+$/.test(cid)) {
    return res.json({ ok: false, error: "Invalid clan_id" });
  }
  const ch = clanHistory[cid] || { last_info: {}, history: [] };
  const curT = Number(ch.last_info?.total_glory || 0);
  const curW = Number(ch.last_info?.weekly_glory || 0);
  ch.initial_total_glory = curT;
  ch.initial_weekly_glory = curW;
  ch.weekly_baseline_locked = true;
  ch.started_at = nowSec();
  ch.initial_member_glory = { ...(ch.member_glory || {}) };
  ch.history = [
    ...(Array.isArray(ch.history) ? ch.history.slice(-39) : []),
    {
      t: Math.floor(nowSec()),
      time: formatHHMM(),
      total_glory: curT,
      weekly_glory: curW,
      weekly_gained: 0,
      total_gained: 0,
    },
  ];
  clanHistory[cid] = ch;
  writeJsonSafe(CLAN_HISTORY_FILE, clanHistory);
  botState.log(`[GUILD] Baseline reset for clan ${cid}`, "info");
  res.json(buildClanSummary(cid, region));
});

// ==================== USER & AUTH APIs ====================
app.post("/api/auth/register", (req, res) => {
  const u = String(req.body?.username || "").trim().toLowerCase();
  const p = String(req.body?.password || "").trim();
  if (!u || p.length < 4) {
    return res.json({ ok: false, error: "Invalid username or password" });
  }
  if (users[u]) {
    return res.json({ ok: false, error: "Username already exists" });
  }
  users[u] = {
    password: hashPassword(p),
    is_admin: false,
    credits: 20,
    guilds: [],
    created: nowSec(),
  };
  writeJsonSafe(USERS_FILE, users);
  res.json({ ok: true });
});

app.post("/api/auth/login", (req, res) => {
  const u = String(req.body?.username || "").trim().toLowerCase();
  const p = String(req.body?.password || "").trim();
  const rec = users[u];
  if (!rec || rec.password !== hashPassword(p)) {
    return res.json({ ok: false, error: "Invalid credentials" });
  }
  const tok = makeSessionToken();
  sessions.set(tok, { username: u, is_admin: Boolean(rec.is_admin), created: nowSec() });
  setSessionCookie(req, res, tok, 86400 * 7 * 1000);
  res.json({ ok: true, is_admin: Boolean(rec.is_admin), token: tok });
});

app.post("/api/auth/logout", (req, res) => {
  const tok = getSessionToken(req);
  if (tok) sessions.delete(tok);
  clearSessionCookie(req, res);
  res.json({ ok: true });
});

app.get("/api/auth/me", (req, res) => {
  const s = getCurrentUser(req);
  if (!s) return res.json({ ok: false, error: "Not authenticated" });
  const rec = users[s.username] || {};
  res.json({
    ok: true,
    username: s.username,
    is_admin: Boolean(s.is_admin),
    credits: rec.credits || 0,
    guilds: Array.isArray(rec.guilds) ? rec.guilds : [],
  });
});

app.post("/api/user/redeem", (req, res) => {
  const s = requireAuth(req, res);
  if (!s) return;
  const code = String(req.body?.code || "").trim().toUpperCase();
  if (!coupons[code] || coupons[code].used_by) {
    return res.json({ ok: false, error: "Invalid or expired coupon" });
  }
  const credits = Number(coupons[code].credits || 0);
  coupons[code].used_by = s.username;
  coupons[code].used_at = nowSec();
  writeJsonSafe(COUPONS_FILE, coupons);

  users[s.username] = users[s.username] || { credits: 0, guilds: [], created: nowSec() };
  users[s.username].credits = Number(users[s.username].credits || 0) + credits;
  writeJsonSafe(USERS_FILE, users);

  res.json({
    ok: true,
    credits_added: credits,
    new_balance: users[s.username].credits,
  });
});

app.post("/api/user/start_guild", (req, res) => {
  const s = requireAuth(req, res);
  if (!s) return;
  const guildId = String(req.body?.clan_id || req.body?.guild_id || "").trim();
  const count = Math.max(1, Math.min(4, Number(req.body?.count || 4)));
  const region = String(req.body?.region || "BD").toUpperCase();
  if (!guildId) {
    return res.json({ ok: false, error: "Guild / Clan ID is required" });
  }
  if (botState.creating) {
    return res.json({
      ok: false,
      error: "Another squad launch is already in progress. Wait a moment and retry.",
    });
  }
  const u = users[s.username];
  if (!u || Number(u.credits || 0) < count) {
    return res.json({
      ok: false,
      error: `Insufficient credits (Need ${count}, Have ${u?.credits || 0})`,
    });
  }
  u.credits = Number(u.credits) - count;
  if (!Array.isArray(u.guilds)) u.guilds = [];
  u.guilds.push({
    guild_id: guildId,
    clan_id: guildId,
    count,
    region,
    at: nowSec(),
  });
  writeJsonSafe(USERS_FILE, users);
  simulateSquadCreation(region, guildId, count, s.username);
  res.json({ ok: true, credits_left: u.credits });
});

app.post("/api/user/change_password", (req, res) => {
  const s = requireAuth(req, res);
  if (!s) return;
  const oldPw = String(req.body?.old_password || "").trim();
  const newPw = String(req.body?.new_password || "").trim();
  if (!oldPw || !newPw) return res.json({ ok: false, error: "Password required" });
  if (newPw.length < 4) return res.json({ ok: false, error: "New password too short (min 4)" });
  const u = users[s.username];
  if (!u || u.password !== hashPassword(oldPw)) {
    return res.json({ ok: false, error: "Incorrect current password" });
  }
  u.password = hashPassword(newPw);
  writeJsonSafe(USERS_FILE, users);
  res.json({ ok: true });
});

app.get("/api/user/squad_info", (req, res) => {
  const s = requireAuth(req, res);
  if (!s) return;
  const clanId = String(req.query?.clan_id || "").trim();
  const groupId = String(req.query?.group_id || "").trim();
  if (!clanId && !groupId) {
    return res.json({ ok: false, error: "clan_id or group_id is required" });
  }
  const bots = [];
  for (const t of botState.teams.values()) {
    const tgid = String(t.group_id || t.clan_id || "");
    const tcid = String(t.clan_id || "");
    if (groupId && tgid !== groupId) continue;
    if (!groupId && clanId && tcid !== clanId) continue;
    for (const a of t.accounts || []) {
      const authUid = String(a.uid || "").trim();
      const accountId = String(a.account_id || "").trim();
      const live = botState.getAccount(authUid) || botState.getAccount(accountId) || {};
      const cached = tokenCache[authUid] || {};
      bots.push({
        nickname: live.nickname || a.nickname || `EXL_${authUid.slice(-4)}`,
        account_id: accountId || authUid,
        auth_uid: authUid,
        password: "",
        token: cached.token ? "[CACHED]" : "",
        level: Number(live.level || a.level || 2),
        region: String(live.region || t.region || "BD"),
      });
    }
  }
  res.json({ ok: true, clan_id: clanId, group_id: groupId, bots });
});

app.get("/api/user/history", (req, res) => {
  const s = requireAuth(req, res);
  if (!s) return;
  const u = users[s.username] || {};
  const guilds = (Array.isArray(u.guilds) ? [...u.guilds] : []).sort(
    (a, b) => Number(b.at || 0) - Number(a.at || 0)
  );
  for (const g of guilds) {
    const gid = String(g.clan_id || g.guild_id || "");
    let currentBots = 0;
    for (const t of botState.teams.values()) {
      if (String(t.clan_id || "") === gid) currentBots += (t.accounts || []).length;
    }
    g.current_bots = currentBots;
  }
  res.json({ ok: true, history: guilds });
});

app.get("/api/notices", (_req, res) => {
  res.json({
    ok: true,
    notices: notices.filter((n) => n && n.active !== false),
  });
});

// ==================== ADMIN APIs ====================
app.post("/api/admin/login", (req, res) => {
  const pw = String(req.body?.password || "");
  if (pw !== ADMIN_PASSWORD) {
    return res.json({ ok: false, error: "Incorrect admin password" });
  }
  const token = makeSessionToken();
  sessions.set(token, { username: "__admin__", is_admin: true, created: nowSec() });
  setSessionCookie(req, res, token, 86400 * 1000);
  res.json({ ok: true, token });
});

app.post("/api/admin/coupon/create", (req, res) => {
  if (!requireAdmin(req, res)) return;
  const credits = Math.max(1, Number(req.body?.credits || 1));
  const count = Math.max(1, Math.min(20, Number(req.body?.count || 1)));
  const codes = [];
  const now = nowSec();
  for (let i = 0; i < count; i += 1) {
    const code = "EXL-" + crypto.randomBytes(4).toString("hex").toUpperCase();
    coupons[code] = { credits, created: now, used_by: null };
    codes.push(code);
  }
  writeJsonSafe(COUPONS_FILE, coupons);
  res.json({ ok: true, code: codes[0], codes, credits, count: codes.length });
});

app.post("/api/admin/coupon/delete", (req, res) => {
  if (!requireAdmin(req, res)) return;
  const mode = String(req.body?.mode || "single").trim().toLowerCase();
  const code = String(req.body?.code || "").trim().toUpperCase();
  let removed = 0;
  if (mode === "used") {
    for (const k of Object.keys(coupons)) {
      if (coupons[k]?.used_by) {
        delete coupons[k];
        removed += 1;
      }
    }
  } else if (code && coupons[code]) {
    delete coupons[code];
    removed = 1;
  } else {
    return res.json({ ok: false, error: "Coupon not found" });
  }
  writeJsonSafe(COUPONS_FILE, coupons);
  res.json({ ok: true, removed });
});

app.get("/api/admin/coupons", (req, res) => {
  if (!requireAdmin(req, res)) return;
  const out = Object.entries(coupons)
    .map(([code, v]) => ({ code, ...v }))
    .sort((a, b) => Number(b.created || 0) - Number(a.created || 0));
  res.json({ ok: true, coupons: out });
});

app.get("/api/admin/users", (req, res) => {
  if (!requireAdmin(req, res)) return;
  const out = Object.entries(users)
    .map(([username, v]) => ({
      username,
      credits: v.credits || 0,
      guilds: Array.isArray(v.guilds) ? v.guilds : [],
      created: v.created || 0,
    }))
    .sort((a, b) => Number(b.created || 0) - Number(a.created || 0));
  res.json({ ok: true, users: out });
});

app.post("/api/admin/user/action", (req, res) => {
  if (!requireAdmin(req, res)) return;
  const username = String(req.body?.username || "").trim().toLowerCase();
  const action = String(req.body?.action || "").trim().toLowerCase();
  if (action === "create_user") {
    const pw = String(req.body?.password || "").trim();
    const cr = Math.max(0, Number(req.body?.credits || 0));
    if (username.length < 3 || !/^[a-z0-9]+$/i.test(username)) {
      return res.json({ ok: false, error: "Username must be >=3 alphanumeric chars" });
    }
    if (pw.length < 4) {
      return res.json({ ok: false, error: "Password must be at least 4 characters" });
    }
    if (users[username]) {
      return res.json({ ok: false, error: "Username already exists" });
    }
    users[username] = {
      password: hashPassword(pw),
      credits: cr,
      created: nowSec(),
      guilds: [],
      is_admin: false,
    };
    writeJsonSafe(USERS_FILE, users);
    return res.json({ ok: true, username, credits: cr });
  }
  if (!users[username]) return res.json({ ok: false, error: "User not found" });
  if (action === "set_credits") {
    const val = Math.max(0, Number(req.body?.credits || 0));
    users[username].credits = val;
    writeJsonSafe(USERS_FILE, users);
    return res.json({ ok: true, new_balance: val });
  }
  if (action === "reset_password") {
    const pw = String(req.body?.password || "").trim();
    if (pw.length < 4) {
      return res.json({ ok: false, error: "Password must be at least 4 characters" });
    }
    users[username].password = hashPassword(pw);
    writeJsonSafe(USERS_FILE, users);
    return res.json({ ok: true });
  }
  if (action === "delete_user") {
    if (users[username].is_admin) {
      return res.json({ ok: false, error: "Cannot delete admin account" });
    }
    delete users[username];
    writeJsonSafe(USERS_FILE, users);
    return res.json({ ok: true });
  }
  res.json({ ok: false, error: "Invalid user action" });
});

app.post("/api/admin/credits/add", (req, res) => {
  if (!requireAdmin(req, res)) return;
  const username = String(req.body?.username || "").trim().toLowerCase();
  const amount = Number(req.body?.amount || 0);
  if (!users[username]) return res.json({ ok: false, error: "User not found" });
  users[username].credits = Number(users[username].credits || 0) + amount;
  writeJsonSafe(USERS_FILE, users);
  res.json({ ok: true, new_balance: users[username].credits });
});

app.get("/api/admin/notices", (req, res) => {
  if (!requireAdmin(req, res)) return;
  res.json({ ok: true, notices });
});

app.post("/api/admin/notice/create", (req, res) => {
  if (!requireAdmin(req, res)) return;
  const title = String(req.body?.title || "").trim();
  const message = String(req.body?.message || "").trim();
  if (!title || !message) {
    return res.json({ ok: false, error: "Title and message required" });
  }
  notices.push({
    id: crypto.randomBytes(6).toString("hex"),
    title,
    message,
    active: true,
    created: nowSec(),
  });
  writeJsonSafe(NOTICES_FILE, notices);
  res.json({ ok: true });
});

app.post("/api/admin/notice/dismiss", (req, res) => {
  if (!requireAdmin(req, res)) return;
  const nid = String(req.body?.id || "").trim();
  notices = notices.filter((n) => n.id !== nid);
  writeJsonSafe(NOTICES_FILE, notices);
  res.json({ ok: true });
});

app.get("/api/admin/stats", (req, res) => {
  if (!requireAdmin(req, res)) return;
  const userList = Object.values(users);
  const couponList = Object.values(coupons);
  const totalSpent = userList.reduce(
    (sum, u) => sum + (Array.isArray(u.guilds) ? u.guilds.reduce((gs, g) => gs + Number(g.count || 0), 0) : 0),
    0
  );
  const accs = Array.from(botState.accounts.values());
  const onlineBots = accs.filter((a) => !a.is_paused && isOnlineStatus(a.status)).length;
  const activeMatches = accs.reduce((sum, a) => sum + Number(a.active_matches || 0), 0);
  const liveWeeklyGlory = Object.values(clanHistory).reduce(
    (sum, ch) => sum + Number(ch?.last_info?.weekly_glory || 0),
    0
  );

  res.json({
    ok: true,
    total_users: userList.length,
    total_credits: userList.reduce((sum, u) => sum + Number(u.credits || 0), 0),
    total_spent: totalSpent,
    total_coupons: couponList.length,
    total_coupon_credits: couponList.reduce((sum, c) => sum + Number(c.credits || 0), 0),
    total_glory: liveWeeklyGlory || Number(gloryData?.total || 0),
    total_matches: botState.totalMatches,
    online_bots: onlineBots,
    total_bots: accs.length,
    active_matches: activeMatches,
  });
});

app.get("/api/admin/history", (req, res) => {
  if (!requireAdmin(req, res)) return;
  const rows = [];
  for (const [uname, u] of Object.entries(users)) {
    for (const g of Array.isArray(u.guilds) ? u.guilds : []) {
      rows.push({
        username: uname,
        guild_id: g.clan_id || g.guild_id,
        count: g.count,
        region: g.region || "BD",
        at: g.at || 0,
      });
    }
  }
  rows.sort((a, b) => Number(b.at || 0) - Number(a.at || 0));
  res.json({ ok: true, history: rows.slice(0, 500) });
});

app.get("/api/admin/squads", (req, res) => {
  if (!requireAdmin(req, res)) return;
  res.json({
    ok: true,
    teams: buildEnrichedTeams(),
    max_concurrent_matches: engineSettings.max_concurrent_matches,
  });
});

app.get("/api/admin/settings", (req, res) => {
  if (!requireAdmin(req, res)) return;
  res.json({ ok: true, ...engineSettings });
});

app.post("/api/admin/settings", (req, res) => {
  if (!requireAdmin(req, res)) return;
  const b = req.body || {};
  if (b.max_concurrent_matches !== undefined) {
    engineSettings.max_concurrent_matches = Math.max(0, Math.floor(Number(b.max_concurrent_matches)));
  }
  if (b.match_idle_timeout !== undefined) {
    engineSettings.match_idle_timeout = Math.max(8.0, Number(b.match_idle_timeout));
  }
  if (b.match_search_timeout !== undefined) {
    engineSettings.match_search_timeout = Math.max(15.0, Number(b.match_search_timeout));
  }
  if (b.token_cache_ttl !== undefined) {
    engineSettings.token_cache_ttl = Math.max(300, Math.floor(Number(b.token_cache_ttl)));
  }
  if (b.new_match_delay !== undefined) {
    engineSettings.new_match_delay = Math.max(0.0, Number(b.new_match_delay));
  }
  botState.log(
    `[ADMIN] Engine updated: MaxConc=${engineSettings.max_concurrent_matches}, Idle=${engineSettings.match_idle_timeout}s, Search=${engineSettings.match_search_timeout}s, Delay=${engineSettings.new_match_delay}s`,
    "info"
  );
  res.json({ ok: true, ...engineSettings });
});

app.post("/api/admin/bulk", (req, res) => {
  if (!requireAdmin(req, res)) return;
  const action = String(req.body?.action || "").trim().toLowerCase();
  if (action === "clear_logs") {
    botState.logs = [];
    return res.json({ ok: true, message: "Logs cleared" });
  }
  if (action === "sync_guilds") {
    const cids = new Set();
    for (const t of botState.teams.values()) {
      if (t.clan_id) cids.add(String(t.clan_id));
    }
    botState.log(
      `[GUILD] Synced cached snapshots for ${cids.size} guild(s) (live Garena API unavailable in Node runtime)`,
      "info"
    );
    return res.json({ ok: true, synced: cids.size });
  }
  if (action === "pause_all" || action === "resume_all") {
    const newP = action === "pause_all";
    for (const u of botState.accounts.keys()) {
      botState.togglePause(u, newP);
    }
    return res.json({ ok: true, paused: newP, affected: botState.accounts.size });
  }
  if (action === "restart_all") {
    let restarted = 0;
    for (const t of botState.teams.values()) {
      restarted += restartTeamAccounts(t);
    }
    return res.json({ ok: true, restarted, squads: botState.teams.size });
  }
  res.json({ ok: false, error: "Invalid bulk action" });
});

app.get("/api/admin/logs", (req, res) => {
  if (!requireAdmin(req, res)) return;
  res.json({ ok: true, logs: botState.logs.slice(-150) });
});

// ==================== SERVER START ====================
app.listen(PORT, HOST, () => {
  console.log(`[EXL OK] EXL Glory Web Server Online -> http://${HOST}:${PORT}`);
  console.log(`[EXL INFO] User Portal      : http://localhost:${PORT}/`);
  console.log(`[EXL INFO] Guild Dashboard  : http://localhost:${PORT}/dashboard`);
  console.log(`[EXL INFO] Live Console     : http://localhost:${PORT}/index`);
  console.log(`[EXL INFO] Admin Panel      : http://localhost:${PORT}/admin-panel`);
});
