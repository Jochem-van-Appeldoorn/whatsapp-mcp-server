import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const dir = mkdtempSync(join(tmpdir(), "whatsapp-mcp-test-"));
process.env.WHATSAPP_MCP_CONFIG_DIR = dir;
process.env.WHATSAPP_MCP_DB_PATH = join(dir, "whatsapp.db");

const db = await import("../dist/db.js");

test("saved name outranks profile and is not downgraded by pushName", () => {
  const pn = "10000000001@s.whatsapp.net";
  const lid = "10000000001@lid";
  db.upsertContactName([lid, pn], "Example Profile", "profile");
  assert.equal(db.getDisplayName(lid), "Example Profile");
  assert.equal(db.getContact(pn)?.name_source, "profile");

  db.upsertContactName([pn, lid], "Example Saved", "saved");
  db.upsertContactName([lid], "Renamed Profile", "profile");
  db.upsertContactName([lid], "Example Verified", "verified");

  const contact = db.getContact(lid);
  assert.equal(contact?.name, "Example Saved");
  assert.equal(contact?.name_source, "saved");
  assert.equal(contact?.saved_name, "Example Saved");
  assert.equal(contact?.profile_name, "Renamed Profile");
  assert.equal(contact?.verified_name, "Example Verified");
  assert.equal(db.getDisplayName(pn), "Example Saved");
});

test("verified outranks profile, username is last resort", () => {
  const jid = "10000000002@s.whatsapp.net";
  db.upsertContactName([jid], "example-user", "username");
  db.upsertContactName([jid], "Profile Two", "profile");
  db.upsertContactName([jid], "Verified Two", "verified");
  assert.equal(db.getDisplayName(jid), "Verified Two");
  assert.equal(db.getContact(jid)?.name_source, "verified");
});

test("history chat displayName is profile and LID chat inherits saved alias name", () => {
  const pn = "10000000003@s.whatsapp.net";
  const lid = "10000000003@lid";
  db.upsertChat(lid, "History Profile", false, 1000, "profile", [pn]);
  assert.equal(db.getChat(lid)?.name, "History Profile");
  assert.equal(db.getChat(lid)?.name_source, "profile");

  db.upsertContactName([pn], "Saved Three", "saved");
  assert.equal(db.getChat(lid)?.name, "Saved Three");
  assert.equal(db.getChat(lid)?.name_source, "saved");
});

test("search matches saved/profile names and dedupes aliases", () => {
  assert.equal(db.searchContacts("Example Saved").length, 1);
  assert.equal(db.searchContacts("Renamed Profile").length, 1);
  assert.equal(db.searchContacts("Saved Three").length, 1);
});
