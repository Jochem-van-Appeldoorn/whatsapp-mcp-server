import makeWASocket, {
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  downloadMediaMessage,
  DisconnectReason,
  decodeSyncdSnapshot,
  extractSyncdPatches,
  proto,
  type Chat,
  type Contact,
  type WASocket,
} from "@whiskeysockets/baileys";
import { Boom } from "@hapi/boom";
import qrcode from "qrcode-terminal";
import pino from "pino";
import { writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { AUTH_DIR, DOWNLOADS_DIR, CONFIG_DIR } from "./paths.js";
import {
  insertMessage,
  linkContactAliases,
  upsertContactName,
  upsertChat,
  upsertMediaMessage,
  getMediaMessageRaw,
  type MessageRow,
} from "./db.js";

const MEDIA_TYPES = new Set(["image", "video", "audio", "document", "sticker"]);

const RECONNECT_BASE_MS = 1_000;
const RECONNECT_MAX_MS = 60_000;
const CONNECT_WAIT_MS = 45_000;

const HANDLED_EVENTS = [
  "creds.update",
  "connection.update",
  "messages.upsert",
  "messaging-history.set",
  "chats.upsert",
  "chats.update",
  "contacts.upsert",
  "contacts.update",
  "lid-mapping.update",
] as const;

const logger = pino({ level: "silent" });

let sock: WASocket | undefined;
let connectionState: "connecting" | "open" | "closed" = "connecting";
let linkedNumber: string | undefined;
let lastConnectedAt: number | undefined;

// Elke socket krijgt een eigen epoch. Alleen de socket die nog de actuele is mag
// een reconnect starten; events van een afgedankte socket worden genegeerd.
let socketEpoch = 0;
let reconnectAttempts = 0;
let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
let contactSnapshotDone = false;

function log(message: string) {
  console.log(`${new Date().toISOString()} ${message}`);
}

export function getStatus() {
  return { connectionState, linkedNumber, lastConnectedAt };
}

export function getSocket(): WASocket {
  if (!sock) throw new Error("WhatsApp socket not initialized yet");
  return sock;
}

// Wacht tot de verbinding open is. Zonder deze gate stuurt een send naar een
// socket die net wegvalt, en blijft die call hangen tot de media-upload opgeeft.
export async function waitUntilConnected(timeoutMs = CONNECT_WAIT_MS): Promise<WASocket> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (sock && connectionState === "open") return sock;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`WhatsApp-verbinding is niet open (status: ${connectionState}) na ${Math.round(timeoutMs / 1000)}s wachten.`);
}

// Zonder expliciete teardown blijft een afgedankte socket zijn keep-alive-timer
// draaien, time-outen met code 408, en via zijn nog aangehechte listener een
// nieuwe socket starten. Dat vermenigvuldigt zich per ronde.
async function teardownSocket(target: WASocket | undefined) {
  if (!target) return;
  for (const event of HANDLED_EVENTS) {
    try {
      target.ev.removeAllListeners(event);
    } catch {
      // listener was er al niet meer
    }
  }
  try {
    await target.end(undefined);
  } catch {
    // socket lag al plat
  }
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  const delay = Math.min(RECONNECT_BASE_MS * 2 ** reconnectAttempts, RECONNECT_MAX_MS);
  reconnectAttempts += 1;
  log(`Herverbinden over ${Math.round(delay / 1000)}s (poging ${reconnectAttempts}).`);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = undefined;
    connectWhatsApp().catch((err) => {
      log(`Reconnect mislukt: ${err instanceof Error ? err.message : String(err)}`);
      scheduleReconnect();
    });
  }, delay);
}

function extractText(msg: proto.IWebMessageInfo): string | null {
  const m = msg.message;
  if (!m) return null;
  return (
    m.conversation ??
    m.extendedTextMessage?.text ??
    m.imageMessage?.caption ??
    m.videoMessage?.caption ??
    m.documentMessage?.caption ??
    null
  );
}

function messageType(msg: proto.IWebMessageInfo): string {
  const m = msg.message;
  if (!m) return "unknown";
  if (m.conversation || m.extendedTextMessage) return "text";
  if (m.imageMessage) return "image";
  if (m.videoMessage) return "video";
  if (m.audioMessage) return "audio";
  if (m.documentMessage) return "document";
  if (m.stickerMessage) return "sticker";
  return "other";
}

function contactIds(contact: Partial<Contact>): string[] {
  return [contact.id, contact.lid, contact.phoneNumber].filter(
    (id): id is string => typeof id === "string" && id.includes("@")
  );
}

/**
 * Baileys copies Conversation.displayName into Contact.name during history
 * sync. That is profile data, not proof of an address-book name, so history
 * names are recorded as profile. App-state contact actions are saved names.
 */
function ingestContact(contact: Partial<Contact>, origin: "history" | "appstate" | "live") {
  const ids = contactIds(contact);
  if (!ids.length) return;
  linkContactAliases(ids);
  if (contact.name) upsertContactName(ids, contact.name, origin === "history" ? "profile" : "saved");
  if (contact.verifiedName) upsertContactName(ids, contact.verifiedName, "verified");
  if (contact.notify) upsertContactName(ids, contact.notify, "profile");
  if (contact.username) upsertContactName(ids, contact.username, "username");
  if (!contact.name && !contact.verifiedName && !contact.notify && !contact.username) {
    upsertContactName(ids, null, "profile");
  }
}

function ingestChat(chat: Partial<Chat>) {
  if (!chat.id || chat.id === "status@broadcast") return;
  const aliases = [chat.lidJid, chat.accountLid, chat.pnJid].filter(
    (id): id is string => typeof id === "string" && id.includes("@")
  );
  const isGroup = chat.id.endsWith("@g.us");
  const name = chat.name ?? chat.displayName ?? null;
  upsertChat(
    chat.id,
    name,
    isGroup,
    chat.conversationTimestamp ? Number(chat.conversationTimestamp) * 1000 : null,
    isGroup ? "group" : "profile",
    aliases
  );
  if (!isGroup && chat.username) upsertContactName([chat.id, ...aliases], chat.username, "username");
}

/**
 * Requests only the critical_unblock_low snapshot and applies only
 * contactAction/lidContactAction mutations. Every other app-state action
 * (read/archive/delete/etc.) is ignored, and the local app-state version is
 * not advanced. This recovers saved address-book names for contacts that
 * have not messaged since pairing.
 */
async function fetchSavedContactSnapshot(socket: WASocket, state: Awaited<ReturnType<typeof useMultiFileAuthState>>["state"]) {
  const getKey = async (keyId: string) => {
    const keys = await state.keys.get("app-state-sync-key", [keyId]);
    return keys[keyId];
  };
  const result = await socket.query({
    tag: "iq",
    attrs: { to: "s.whatsapp.net", xmlns: "w:sync:app:state", type: "set" },
    content: [
      {
        tag: "sync",
        attrs: {},
        content: [
          {
            tag: "collection",
            attrs: { name: "critical_unblock_low", version: "0", return_snapshot: "true" },
          },
        ],
      },
    ],
  });
  const decoded = await extractSyncdPatches(result, {});
  const snapshot = decoded.critical_unblock_low?.snapshot;
  if (!snapshot) throw new Error("critical_unblock_low snapshot missing from response");
  const { mutationMap } = await decodeSyncdSnapshot(
    "critical_unblock_low",
    snapshot,
    getKey,
    undefined,
    true,
    logger
  );
  let saved = 0;
  let ignored = 0;
  for (const mutation of Object.values(mutationMap)) {
    const action = (mutation.syncAction?.value ?? mutation.syncAction ?? {}) as Record<string, any>;
    const contact = action.contactAction ?? action.lidContactAction;
    if (!contact) {
      ignored += 1;
      continue;
    }
    const id = mutation.syncAction?.index?.[1] ?? mutation.index?.[1];
    if (!id) continue;
    const ids = [id, contact.lidJid, contact.pnJid].filter(
      (value): value is string => typeof value === "string" && value.includes("@")
    );
    linkContactAliases(ids);
    const name = contact.fullName || contact.firstName || null;
    if (name) {
      upsertContactName(ids, name, "saved");
      saved += 1;
    }
    if (contact.username) upsertContactName(ids, contact.username, "username");
  }
  log(`Saved-contact snapshot applied: ${saved} saved names, ${ignored} non-contact actions ignored.`);
}

async function handleIncomingMessage(msg: proto.IWebMessageInfo) {
  if (!msg.key) return;
  const chatJid = msg.key.remoteJid;
  if (!chatJid || chatJid === "status@broadcast") return;

  const id = msg.key.id ?? "";
  const fromMe = msg.key.fromMe ?? false;
  const sender = fromMe ? undefined : (msg.key.participant ?? chatJid);
  const timestamp = Number(msg.messageTimestamp ?? Date.now() / 1000) * 1000;

  const row: MessageRow = {
    chat_jid: chatJid,
    id,
    from_me: fromMe ? 1 : 0,
    sender: sender ?? null,
    text: extractText(msg),
    type: messageType(msg),
    media_path: null,
    timestamp,
  };
  insertMessage(row);

  if (MEDIA_TYPES.has(row.type)) {
    upsertMediaMessage(chatJid, id, Buffer.from(proto.WebMessageInfo.encode(msg).finish()));
  }

  const key = msg.key as typeof msg.key & { remoteJidAlt?: string; participantAlt?: string };
  linkContactAliases([chatJid, key.remoteJidAlt]);
  if (sender) linkContactAliases([sender, key.participantAlt]);
  const name = msg.pushName ?? undefined;
  if (name && !fromMe && sender) {
    // pushName is the sender's own profile name; it must never downgrade a
    // saved address-book name.
    upsertContactName(
      [sender, key.participantAlt, sender === chatJid ? key.remoteJidAlt : undefined],
      name,
      "profile"
    );
  }
}

export function getStoredMediaMessage(chatJid: string, id: string): proto.IWebMessageInfo | undefined {
  const raw = getMediaMessageRaw(chatJid, id);
  if (!raw) return undefined;
  return proto.WebMessageInfo.decode(raw);
}

export async function downloadMessageMedia(msg: proto.IWebMessageInfo): Promise<string> {
  if (!msg.key) throw new Error("Bericht heeft geen key, kan media niet downloaden");
  const buffer = (await downloadMediaMessage(msg as Parameters<typeof downloadMediaMessage>[0], "buffer", {})) as Buffer;
  const ext = messageType(msg);
  const filename = `${msg.key.id}.${ext === "image" ? "jpg" : ext === "video" ? "mp4" : ext === "audio" ? "ogg" : "bin"}`;
  const filePath = join(DOWNLOADS_DIR, filename);
  await writeFile(filePath, buffer);
  return filePath;
}

export async function connectWhatsApp(): Promise<void> {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = undefined;
  }
  await teardownSocket(sock);
  sock = undefined;

  const epoch = ++socketEpoch;
  connectionState = "connecting";

  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const { version } = await fetchLatestBaileysVersion();

  const current = makeWASocket({
    version,
    auth: state,
    logger,
    printQRInTerminal: false,
    // WhatsApp weigerde het koppelen (401) zolang hier een niet-bestaand
    // platform stond ("whatsapp-mcp-server"). Houd dit een herkenbare
    // desktop-identificatie.
    browser: ["Mac OS", "Chrome", "121.0.0"],
    // Anders staat het account permanent "online" zolang de server draait,
    // en onderdrukt WhatsApp pushmeldingen naar de telefoon.
    markOnlineOnConnect: false,
    keepAliveIntervalMs: 30_000,
    connectTimeoutMs: 60_000,
    defaultQueryTimeoutMs: 60_000,
  });
  sock = current;

  current.ev.on("creds.update", saveCreds);

  current.ev.on("connection.update", (update) => {
    if (epoch !== socketEpoch) return;
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      console.log("\nScan deze QR-code met WhatsApp (Gekoppelde apparaten > Apparaat koppelen):\n");
      qrcode.generate(qr, { small: true });
      writeFile(join(CONFIG_DIR, "qr.txt"), qr).catch(() => {});
    }

    if (connection === "open") {
      rm(join(CONFIG_DIR, "qr.txt"), { force: true }).catch(() => {});
      connectionState = "open";
      lastConnectedAt = Date.now();
      reconnectAttempts = 0;
      linkedNumber = current.user?.id?.split(":")[0];
      log(`WhatsApp verbonden als ${linkedNumber}`);
      if (!contactSnapshotDone) {
        fetchSavedContactSnapshot(current, state)
          .then(() => {
            contactSnapshotDone = true;
          })
          .catch((err) => log(`Saved-contact snapshot failed: ${err instanceof Error ? err.message : String(err)}`));
      }
    } else if (connection === "close") {
      connectionState = "closed";
      const statusCode = (lastDisconnect?.error as Boom | undefined)?.output?.statusCode;
      const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
      log(`WhatsApp-verbinding gesloten (code ${statusCode}). Herverbinden: ${shouldReconnect}`);
      if (shouldReconnect) {
        scheduleReconnect();
      } else {
        log("Sessie uitgelogd. Verwijder de auth-map en scan opnieuw een QR-code.");
      }
    } else if (connection === "connecting") {
      connectionState = "connecting";
    }
  });

  current.ev.on("messages.upsert", ({ messages }) => {
    for (const msg of messages) {
      handleIncomingMessage(msg).catch((err) => console.error("Fout bij verwerken bericht:", err));
    }
  });

  current.ev.on("messaging-history.set", ({ chats, contacts, messages, lidPnMappings }) => {
    for (const mapping of lidPnMappings ?? []) {
      if (mapping.lid && mapping.pn) upsertContactName([mapping.lid, mapping.pn], null, "profile");
    }
    for (const chat of chats) ingestChat(chat);
    for (const contact of contacts) ingestContact(contact, "history");
    for (const msg of messages) {
      handleIncomingMessage(msg).catch((err) => console.error("Fout bij verwerken geschiedenis:", err));
    }
  });

  current.ev.on("chats.upsert", (chats) => {
    for (const chat of chats) ingestChat(chat);
  });

  current.ev.on("chats.update", (chats) => {
    for (const chat of chats) ingestChat(chat);
  });

  current.ev.on("lid-mapping.update", ({ lid, pn }) => {
    if (lid && pn) upsertContactName([lid, pn], null, "profile");
  });

  current.ev.on("contacts.upsert", (contacts) => {
    for (const contact of contacts) ingestContact(contact, "appstate");
  });

  current.ev.on("contacts.update", (contacts) => {
    for (const contact of contacts) ingestContact(contact, "live");
  });
}
