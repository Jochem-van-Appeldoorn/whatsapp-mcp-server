import Database from "better-sqlite3";
import { DB_PATH } from "./paths.js";

export const db = new Database(DB_PATH);
db.pragma("journal_mode = WAL");

db.exec(`
  CREATE TABLE IF NOT EXISTS chats (
    jid TEXT PRIMARY KEY,
    name TEXT,
    name_source TEXT,
    is_group INTEGER NOT NULL DEFAULT 0,
    last_message_ts INTEGER,
    last_notified_ts INTEGER
  );

  CREATE TABLE IF NOT EXISTS messages (
    chat_jid TEXT NOT NULL,
    id TEXT NOT NULL,
    from_me INTEGER NOT NULL,
    sender TEXT,
    text TEXT,
    type TEXT NOT NULL DEFAULT 'text',
    media_path TEXT,
    timestamp INTEGER NOT NULL,
    PRIMARY KEY (chat_jid, id)
  );
  CREATE INDEX IF NOT EXISTS idx_messages_chat_ts ON messages (chat_jid, timestamp);

  CREATE TABLE IF NOT EXISTS contacts (
    jid TEXT PRIMARY KEY,
    name TEXT,
    name_source TEXT,
    saved_name TEXT,
    profile_name TEXT,
    verified_name TEXT,
    username TEXT,
    number TEXT
  );

  CREATE TABLE IF NOT EXISTS contact_aliases (
    jid TEXT NOT NULL,
    alias_jid TEXT NOT NULL,
    PRIMARY KEY (jid, alias_jid)
  );

  CREATE TABLE IF NOT EXISTS media_messages (
    chat_jid TEXT NOT NULL,
    id TEXT NOT NULL,
    raw BLOB NOT NULL,
    PRIMARY KEY (chat_jid, id)
  );
`);

function ensureColumn(table: string, column: string, definition: string) {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  if (!columns.some((c) => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

ensureColumn("chats", "name_source", "TEXT");
ensureColumn("contacts", "name_source", "TEXT");
ensureColumn("contacts", "saved_name", "TEXT");
ensureColumn("contacts", "profile_name", "TEXT");
ensureColumn("contacts", "verified_name", "TEXT");
ensureColumn("contacts", "username", "TEXT");
// Legacy rows mixed saved and profile names in one column. Their provenance
// is unknown, so keep them only as a low-priority profile fallback; a later
// saved/verified name will replace the display name without losing profile.
db.exec(`
  UPDATE contacts
  SET profile_name = COALESCE(profile_name, name), name_source = COALESCE(name_source, 'unknown')
  WHERE name IS NOT NULL AND saved_name IS NULL AND profile_name IS NULL AND verified_name IS NULL AND username IS NULL;
`);

export type ContactNameSource = "saved" | "verified" | "profile" | "username" | "unknown" | "group";
const NAME_RANK: Record<ContactNameSource, number> = {
  saved: 4,
  group: 4,
  verified: 3,
  profile: 2,
  username: 1,
  unknown: 0,
};

export interface ChatRow {
  jid: string;
  name: string | null;
  name_source: ContactNameSource | null;
  is_group: number;
  last_message_ts: number | null;
  last_notified_ts: number | null;
}

export interface MessageRow {
  chat_jid: string;
  id: string;
  from_me: number;
  sender: string | null;
  text: string | null;
  type: string;
  media_path: string | null;
  timestamp: number;
}

export interface ContactRow {
  jid: string;
  name: string | null;
  name_source: ContactNameSource | null;
  saved_name: string | null;
  profile_name: string | null;
  verified_name: string | null;
  username: string | null;
  number: string | null;
}

type ContactDetails = Pick<ContactRow, "saved_name" | "profile_name" | "verified_name" | "username" | "number">;

function cleanJids(ids: readonly (string | null | undefined)[]): string[] {
  return [...new Set(ids.filter((id): id is string => typeof id === "string" && id.includes("@")))];
}

function aliasGroup(jid: string): string[] {
  const seen = new Set([jid]);
  const queue = [jid];
  const stmt = db.prepare(`SELECT alias_jid FROM contact_aliases WHERE jid = ?`);
  while (queue.length) {
    const current = queue.shift()!;
    for (const row of stmt.all(current) as { alias_jid: string }[]) {
      if (!seen.has(row.alias_jid)) {
        seen.add(row.alias_jid);
        queue.push(row.alias_jid);
      }
    }
  }
  return [...seen];
}

export function linkContactAliases(ids: readonly (string | null | undefined)[]): string[] {
  const clean = cleanJids(ids);
  if (clean.length < 2) return clean;
  const group = [...new Set(clean.flatMap((id) => aliasGroup(id)))];
  const insert = db.prepare(`INSERT OR IGNORE INTO contact_aliases (jid, alias_jid) VALUES (?, ?)`);
  for (const jid of group) for (const alias of group) if (jid !== alias) insert.run(jid, alias);
  return group;
}

function bestContactName(details: ContactDetails): { name: string | null; source: ContactNameSource | null } {
  if (details.saved_name) return { name: details.saved_name, source: "saved" };
  if (details.verified_name) return { name: details.verified_name, source: "verified" };
  if (details.profile_name) return { name: details.profile_name, source: "profile" };
  if (details.username) return { name: details.username, source: "username" };
  return { name: null, source: null };
}

function mergedContactDetails(group: string[]): ContactDetails {
  const details: ContactDetails = {
    saved_name: null,
    profile_name: null,
    verified_name: null,
    username: null,
    number: null,
  };
  const stmt = db.prepare(`SELECT * FROM contacts WHERE jid = ?`);
  for (const jid of group) {
    const row = stmt.get(jid) as ContactRow | undefined;
    if (!row) continue;
    details.saved_name ??= row.saved_name;
    details.profile_name ??= row.profile_name;
    details.verified_name ??= row.verified_name;
    details.username ??= row.username;
    details.number ??= row.number;
  }
  details.number ??= group.find((jid) => jid.endsWith("@s.whatsapp.net"))?.split("@")[0] ?? null;
  return details;
}

function propagateContactNameToChats(group: string[], details: ContactDetails) {
  const best = bestContactName(details);
  if (!best.name || !best.source) return;
  const stmt = db.prepare(`SELECT * FROM chats WHERE jid = ?`);
  const update = db.prepare(`UPDATE chats SET name = ?, name_source = ? WHERE jid = ?`);
  for (const jid of group) {
    if (jid.endsWith("@g.us")) continue;
    const chat = stmt.get(jid) as ChatRow | undefined;
    if (!chat) continue;
    const currentRank = chat.name_source ? NAME_RANK[chat.name_source] : -1;
    if (!chat.name || NAME_RANK[best.source] >= currentRank) update.run(best.name, best.source, jid);
  }
}

function syncContactGroup(ids: readonly (string | null | undefined)[], patch: Partial<ContactDetails>): string[] {
  const clean = cleanJids(ids);
  if (!clean.length) return [];
  return db.transaction(() => {
    const group = linkContactAliases([...new Set(clean.flatMap((id) => aliasGroup(id)))]);
    const details = mergedContactDetails(group);
    for (const [key, value] of Object.entries(patch)) {
      if (value) details[key as keyof ContactDetails] = value;
    }
    const best = bestContactName(details);
    const upsert = db.prepare(`
      INSERT INTO contacts (jid, name, name_source, saved_name, profile_name, verified_name, username, number)
      VALUES (@jid, @name, @name_source, @saved_name, @profile_name, @verified_name, @username, @number)
      ON CONFLICT(jid) DO UPDATE SET
        name = excluded.name,
        name_source = excluded.name_source,
        saved_name = excluded.saved_name,
        profile_name = excluded.profile_name,
        verified_name = excluded.verified_name,
        username = excluded.username,
        number = excluded.number
    `);
    for (const jid of group) {
      upsert.run({ jid, name: best.name, name_source: best.source, ...details });
    }
    propagateContactNameToChats(group, details);
    return group;
  })();
}

/**
 * Records a contact name with explicit provenance. Saved address-book names
 * outrank verified names, which outrank profile/push names and usernames.
 * Lower-ranked updates are retained in their own column but never downgrade
 * the display name.
 */
export function upsertContactName(
  ids: string | readonly (string | null | undefined)[],
  name: string | null,
  source: Exclude<ContactNameSource, "group">
) {
  const list = typeof ids === "string" ? [ids] : ids;
  if (!name) {
    syncContactGroup(list, {});
    return;
  }
  const field =
    source === "saved"
      ? "saved_name"
      : source === "verified"
        ? "verified_name"
        : source === "username"
          ? "username"
          : "profile_name";
  syncContactGroup(list, { [field]: name });
}

export function upsertContact(
  jid: string,
  name: string | null,
  number: string | null,
  source: Exclude<ContactNameSource, "group"> = "profile"
) {
  const ids = [jid, number ? `${number}@s.whatsapp.net` : null];
  if (name) upsertContactName(ids, name, source);
  else syncContactGroup(ids, { number });
}

const upsertChatStmt = db.prepare(`
  INSERT INTO chats (jid, name, name_source, is_group, last_message_ts)
  VALUES (@jid, @name, @name_source, @is_group, @last_message_ts)
  ON CONFLICT(jid) DO UPDATE SET
    name = CASE
      WHEN excluded.name IS NULL THEN chats.name
      WHEN chats.name IS NULL THEN excluded.name
      WHEN @name_rank >= CASE chats.name_source
        WHEN 'saved' THEN 4 WHEN 'group' THEN 4 WHEN 'verified' THEN 3
        WHEN 'profile' THEN 2 WHEN 'username' THEN 1 ELSE 0 END
      THEN excluded.name ELSE chats.name END,
    name_source = CASE
      WHEN excluded.name IS NULL THEN chats.name_source
      WHEN chats.name IS NULL THEN excluded.name_source
      WHEN @name_rank >= CASE chats.name_source
        WHEN 'saved' THEN 4 WHEN 'group' THEN 4 WHEN 'verified' THEN 3
        WHEN 'profile' THEN 2 WHEN 'username' THEN 1 ELSE 0 END
      THEN excluded.name_source ELSE chats.name_source END,
    is_group = excluded.is_group,
    last_message_ts = MAX(COALESCE(excluded.last_message_ts, 0), COALESCE(chats.last_message_ts, 0))
`);

export function upsertChat(
  jid: string,
  name: string | null,
  isGroup: boolean,
  lastMessageTs: number | null,
  nameSource: ContactNameSource = isGroup ? "group" : "profile",
  aliases: readonly (string | null | undefined)[] = []
) {
  const group = linkContactAliases([jid, ...aliases]);
  if (name && !isGroup && nameSource !== "group") {
    // Conversation displayName/name from history is profile data, not proof
    // of an address-book name. Keep it in the profile column.
    upsertContactName(group, name, nameSource);
  }
  const contact = !isGroup ? getContact(jid) : undefined;
  const displayName = contact?.name ?? name;
  const displaySource = contact?.name_source ?? (name ? nameSource : null);
  upsertChatStmt.run({
    jid,
    name: displayName,
    name_source: displaySource,
    name_rank: displaySource ? NAME_RANK[displaySource] : -1,
    is_group: isGroup ? 1 : 0,
    last_message_ts: lastMessageTs,
  });
}

const insertMessageStmt = db.prepare(`
  INSERT INTO messages (chat_jid, id, from_me, sender, text, type, media_path, timestamp)
  VALUES (@chat_jid, @id, @from_me, @sender, @text, @type, @media_path, @timestamp)
  ON CONFLICT(chat_jid, id) DO UPDATE SET
    text = COALESCE(excluded.text, messages.text),
    media_path = COALESCE(excluded.media_path, messages.media_path)
`);

export function insertMessage(msg: MessageRow) {
  insertMessageStmt.run(msg);
  upsertChat(msg.chat_jid, null, msg.chat_jid.endsWith("@g.us"), msg.timestamp);
}

export function getChats(opts: { limit?: number; includeGroups?: boolean } = {}): ChatRow[] {
  const limit = opts.limit ?? 20;
  const includeGroups = opts.includeGroups ?? true;
  const sql = includeGroups
    ? `SELECT * FROM chats ORDER BY last_message_ts DESC LIMIT ?`
    : `SELECT * FROM chats WHERE is_group = 0 ORDER BY last_message_ts DESC LIMIT ?`;
  return db.prepare(sql).all(limit) as ChatRow[];
}

export function getChat(jid: string): ChatRow | undefined {
  return db.prepare(`SELECT * FROM chats WHERE jid = ?`).get(jid) as ChatRow | undefined;
}

export function getGroups(): ChatRow[] {
  return db.prepare(`SELECT * FROM chats WHERE is_group = 1 ORDER BY last_message_ts DESC`).all() as ChatRow[];
}

export function searchChatsByName(query: string, isGroup?: boolean): ChatRow[] {
  const like = `%${query}%`;
  const sql =
    isGroup === undefined
      ? `SELECT * FROM chats WHERE name LIKE @like ORDER BY last_message_ts DESC LIMIT 20`
      : `SELECT * FROM chats WHERE name LIKE @like AND is_group = @isGroup ORDER BY last_message_ts DESC LIMIT 20`;
  return db.prepare(sql).all({ like, isGroup: isGroup ? 1 : 0 }) as ChatRow[];
}

export function getMessages(opts: {
  chatJid?: string;
  query?: string;
  sender?: string;
  dateFrom?: number;
  dateTo?: number;
  isFromMe?: boolean;
  limit?: number;
}): MessageRow[] {
  const clauses: string[] = [];
  const params: Record<string, unknown> = {};
  if (opts.chatJid) {
    clauses.push("chat_jid = @chatJid");
    params.chatJid = opts.chatJid;
  }
  if (opts.query) {
    clauses.push("text LIKE @query");
    params.query = `%${opts.query}%`;
  }
  if (opts.sender) {
    clauses.push("sender = @sender");
    params.sender = opts.sender;
  }
  if (opts.dateFrom) {
    clauses.push("timestamp >= @dateFrom");
    params.dateFrom = opts.dateFrom;
  }
  if (opts.dateTo) {
    clauses.push("timestamp <= @dateTo");
    params.dateTo = opts.dateTo;
  }
  if (opts.isFromMe !== undefined) {
    clauses.push("from_me = @isFromMe");
    params.isFromMe = opts.isFromMe ? 1 : 0;
  }
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  params.limit = opts.limit ?? 20;
  return db
    .prepare(`SELECT * FROM messages ${where} ORDER BY timestamp DESC LIMIT @limit`)
    .all(params) as MessageRow[];
}

export function getMessageContext(chatJid: string, messageId: string, before = 5, after = 5) {
  const anchor = db
    .prepare(`SELECT * FROM messages WHERE chat_jid = ? AND id = ?`)
    .get(chatJid, messageId) as MessageRow | undefined;
  if (!anchor) return undefined;
  const beforeRows = db
    .prepare(`SELECT * FROM messages WHERE chat_jid = ? AND timestamp < ? ORDER BY timestamp DESC LIMIT ?`)
    .all(chatJid, anchor.timestamp, before) as MessageRow[];
  const afterRows = db
    .prepare(`SELECT * FROM messages WHERE chat_jid = ? AND timestamp > ? ORDER BY timestamp ASC LIMIT ?`)
    .all(chatJid, anchor.timestamp, after) as MessageRow[];
  return { before: beforeRows.reverse(), message: anchor, after: afterRows };
}

export function getLastInteraction(chatJid: string): MessageRow | undefined {
  return db
    .prepare(`SELECT * FROM messages WHERE chat_jid = ? ORDER BY timestamp DESC LIMIT 1`)
    .get(chatJid) as MessageRow | undefined;
}

export function getChatsForSender(jid: string): ChatRow[] {
  return db
    .prepare(
      `SELECT DISTINCT c.* FROM chats c
       WHERE c.jid = @jid
          OR EXISTS (SELECT 1 FROM messages m WHERE m.chat_jid = c.jid AND m.sender = @jid)
       ORDER BY c.last_message_ts DESC`
    )
    .all({ jid }) as ChatRow[];
}

export function searchContacts(query: string): ContactRow[] {
  const like = `%${query}%`;
  const rows = db
    .prepare(
      `SELECT * FROM contacts
       WHERE name LIKE @like OR saved_name LIKE @like OR profile_name LIKE @like
          OR verified_name LIKE @like OR username LIKE @like OR number LIKE @like
       ORDER BY name LIMIT 100`
    )
    .all({ like }) as ContactRow[];
  const seen = new Set<string>();
  const deduped: ContactRow[] = [];
  for (const row of rows) {
    const key = aliasGroup(row.jid).sort().join("|");
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(row);
    if (deduped.length >= 20) break;
  }
  return deduped;
}

export function getContact(jid: string): ContactRow | undefined {
  const group = aliasGroup(jid);
  const details = mergedContactDetails(group);
  const exists = group.some((id) => db.prepare(`SELECT 1 FROM contacts WHERE jid = ?`).get(id));
  if (!exists) return undefined;
  const best = bestContactName(details);
  return { jid, name: best.name, name_source: best.source, ...details };
}

/**
 * Best-effort display name for a JID: contact name, then chat name
 * (group subject), falling back to the bare phone number/id.
 */
export function getDisplayName(jid: string): string {
  const contact = getContact(jid);
  if (contact?.name) return contact.name;
  for (const alias of aliasGroup(jid)) {
    const aliasContact = getContact(alias);
    if (aliasContact?.name) return aliasContact.name;
  }
  const chat = getChat(jid);
  if (chat?.name) return chat.name;
  return jid.split("@")[0];
}

// Dutch/English question starters, used to filter out "conversation just
// ended" messages (e.g. "oke doei", "haha", "👍") that don't actually need
// a reply, so reminders only fire for things that look like open questions.
const QUESTION_STARTERS = [
  "wat", "wanneer", "waar", "wie", "hoe", "waarom", "welke", "welk",
  "kun je", "kan je", "kunnen jullie", "kunnen we", "wil je", "willen jullie",
  "zou je", "zouden jullie", "heb je", "hebben jullie", "ga je", "gaan jullie",
  "mag ik", "mogen we", "is het", "is er", "zijn er", "weet je", "vind je",
  "denk je", "lukt het", "what", "when", "where", "who", "how", "why",
  "which", "can you", "could you", "would you", "do you", "did you",
  "are you", "is it", "have you", "will you", "should",
];

function looksLikeQuestion(text: string | null): boolean {
  if (!text) return false;
  const t = text.trim().toLowerCase();
  if (t.length < 2) return false;
  if (t.includes("?")) return true;
  return QUESTION_STARTERS.some((w) => t === w || t.startsWith(`${w} `) || t.includes(` ${w} `));
}

export function getUnansweredChats(thresholdMinutes: number, maxAgeDays = 30, requireQuestion = true): ChatRow[] {
  const now = Date.now();
  const cutoff = now - thresholdMinutes * 60_000;
  const minTs = now - maxAgeDays * 24 * 60 * 60_000;
  const candidates = db
    .prepare(
      `SELECT c.jid, c.name, c.name_source, c.is_group, c.last_message_ts, c.last_notified_ts, m.text AS last_text
       FROM chats c
       JOIN messages m ON m.chat_jid = c.jid AND m.timestamp = c.last_message_ts AND m.from_me = 0
       WHERE c.is_group = 0
         AND c.last_message_ts IS NOT NULL
         AND c.last_message_ts <= @cutoff
         AND c.last_message_ts >= @minTs
       ORDER BY c.last_message_ts ASC`
    )
    .all({ cutoff, minTs }) as (ChatRow & { last_text: string | null })[];

  return candidates
    .filter((c) => !requireQuestion || looksLikeQuestion(c.last_text))
    .map(({ last_text, ...chat }) => chat);
}

export function markChatNotified(jid: string, ts: number) {
  db.prepare(`UPDATE chats SET last_notified_ts = ? WHERE jid = ?`).run(ts, jid);
}

const upsertMediaMessageStmt = db.prepare(`
  INSERT INTO media_messages (chat_jid, id, raw) VALUES (@chat_jid, @id, @raw)
  ON CONFLICT(chat_jid, id) DO UPDATE SET raw = excluded.raw
`);

export function upsertMediaMessage(chatJid: string, id: string, raw: Buffer) {
  upsertMediaMessageStmt.run({ chat_jid: chatJid, id, raw });
}

export function getMediaMessageRaw(chatJid: string, id: string): Buffer | undefined {
  const row = db.prepare(`SELECT raw FROM media_messages WHERE chat_jid = ? AND id = ?`).get(chatJid, id) as
    | { raw: Buffer }
    | undefined;
  return row?.raw;
}
