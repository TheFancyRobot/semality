// Only opaque message references and the owner's disposition belong in this store.
import { CompactEncrypt } from "./vendor/jose/jwe/compact/encrypt.js";
import { compactDecrypt } from "./vendor/jose/jwe/compact/decrypt.js";
import { importJWK } from "./vendor/jose/key/import.js";

const utf8 = new TextEncoder();
const hex = (bytes) =>
  Array.from(new Uint8Array(bytes), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
const hash = async (text) =>
  hex(await crypto.subtle.digest("SHA-256", utf8.encode(text)));
let database;
function openDatabase() {
  database ??= new Promise((resolve, reject) => {
    const request = indexedDB.open("semality-follow-ups", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("items");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => {
      database = null;
      reject(request.error);
    };
  });
  return database;
}
// The private path keeps its (tenant, recipient, kid) identity and encrypted
// entries. The indexed path keys local-only entries from a purpose-specific seed
// derived server-side, never from a bearer or session value.
export async function openFollowUps(token, profile, vault, seed = "") {
  const db = await openDatabase();
  const hybridModule = vault?.hybridActive ? await import("/review/hybrid.js") : null;
  const identity = vault
    ? [vault.tenant, vault.recipient, vault.keyId].join("/")
    : seed || token;
  const scope = await hash("follow-ups/v1/" + identity);
  const alg = vault ? "RSA-OAEP-256" : "dir";
  const encryptKey = vault
    ? await importJWK(profile.key.publicKey, alg)
    : new Uint8Array(
        await crypto.subtle.digest(
          "SHA-256",
          utf8.encode("follow-up content/v1/" + identity),
        ),
      );
  const decryptKey = vault?.key ?? encryptKey;
  const key = (ref) => hash(scope + "/" + ref.accountId + "/" + ref.messageId);
  async function save(ref, status, initial = false, expected) {
    const id = await key(ref);
    const bookmark = {
      accountId: ref.accountId,
      messageId: ref.messageId,
      threadId: ref.threadId,
      receivedAt: ref.receivedAt,
      ...(ref.encryptedReview && { encryptedReview: true }),
    };
    let box;
    if (vault?.hybridActive) {
      if (!vault.hybrid) throw Error("Unlock your review vault to save follow-ups");
      const { reviewInfo, encodeBytes } = hybridModule;
      const info = reviewInfo(vault.hybrid.keyId, vault.tenant, vault.recipient, scope, id, "semality-follow-up-v2");
      const payload = utf8.encode(JSON.stringify({ ref: bookmark, status }));
      try {
        box = "srev2." + vault.hybrid.keyId + "." + encodeBytes(await vault.hybrid.seal(info, payload));
        if (expected !== undefined) {
          const copy = await hybridModule.openHybridRecord(vault,{accountId:scope,messageId:id},box,"semality-follow-up-v2");
          if (JSON.stringify(copy) !== new TextDecoder().decode(payload)) throw Error("Follow-up upgrade could not be verified");
        }
      } finally { payload.fill(0); }
    } else box = await new CompactEncrypt(
      utf8.encode(JSON.stringify({ ref: bookmark, status })),
    )
      .setProtectedHeader({
        alg,
        enc: "A256GCM",
        typ: "semality-follow-up-v1",
        kid: id,
      })
      .encrypt(encryptKey);
    await new Promise((resolve, reject) => {
      const tx = db.transaction("items", "readwrite");
      const items = tx.objectStore("items"),
        slot = [scope, id];
      let changed = false;
      if (expected !== undefined) {
        const current = items.get(slot);
        current.onsuccess = () => {
          if (current.result === expected) items.put(box,slot);
          else changed = current.result !== undefined && !current.result.startsWith("srev2.");
        };
      } else if (initial) {
        const lookup = items.getKey(slot);
        lookup.onsuccess = () => {
          if (!lookup.result) items.put(box, slot);
        };
      } else items.put(box, slot);
      tx.oncomplete = () => changed
        ? reject(Error("A follow-up changed in another tab. Run the upgrade again."))
        : resolve();
      tx.onabort = () => reject(tx.error);
    });
  }
  async function records(upgrade = false) {
    const boxes = await new Promise((resolve, reject) => {
      const tx = db.transaction("items");
      const store = tx.objectStore("items");
      const range = IDBKeyRange.bound([scope], [scope, []]);
      const values = store.getAll(range), keys = store.getAllKeys(range);
      tx.oncomplete = () => resolve(values.result.map((box, i) => [keys.result[i][1], box]));
      tx.onabort = () => reject(tx.error);
    });
    const rows = [];
    let locked = false;
    async function readBox([slot, box]) {
      if (box.startsWith("srev2.")) {
        if (!vault?.hybrid) { locked = true; return; }
        const item = await hybridModule.openHybridRecord(vault, { accountId: scope, messageId: slot }, box, "semality-follow-up-v2");
        if (slot !== await key(item.ref)) throw Error("Invalid follow-up");
        return item;
      }
      const { plaintext, protectedHeader } = await compactDecrypt(
        box,
        decryptKey,
        {
          keyManagementAlgorithms: [alg],
          contentEncryptionAlgorithms: ["A256GCM"],
        },
      );
      try {
        const data = JSON.parse(new TextDecoder().decode(plaintext));
        if (
          protectedHeader.typ !== "semality-follow-up-v1" ||
          protectedHeader.kid !== slot || slot !== (await key(data.ref))
        )
          throw Error("Invalid follow-up");
        if (upgrade && vault?.hybrid) await save(data.ref,data.status,false,box);
        return data;
      } finally {
        plaintext.fill(0);
      }
    }
    // Keep a large bookmark history from serializing queue startup on a single
    // crypto round trip per entry. Bound in-flight work on the shared worker.
    for (let i = 0; i < boxes.length; i += 16) {
      const batch = await Promise.all(boxes.slice(i,i+16).map(readBox));
      rows.push(...batch.filter(Boolean));
    }
    if (locked && (upgrade || !rows.length)) throw Error("Unlock your review vault to open follow-ups");
    return rows;
  }
  async function forget(ref) {
    const id = await key(ref);
    await new Promise((resolve, reject) => {
      const tx = db.transaction("items", "readwrite");
      tx.objectStore("items").delete([scope, id]);
      tx.oncomplete = resolve;
      tx.onabort = () => reject(tx.error);
    });
  }
  return { save, records, forget };
}
