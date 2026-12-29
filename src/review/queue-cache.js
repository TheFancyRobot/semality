// The gateway releases a different key for each readable card revision. The
// IndexedDB address is a one-way digest and cannot be used to decrypt a card.
const text = new TextEncoder();
let database;
function open() {
  database ??= new Promise((resolve, reject) => {
    const req = indexedDB.open("semality-review-queue", 1);
    req.onupgradeneeded = () => req.result.createObjectStore("cards").createIndex("saved", "saved");
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  }).catch(err => { database = null; throw err; });
  return database;
}
async function slot(key) {
  const digest = await crypto.subtle.digest("SHA-256", text.encode("queue-slot/v1/" + key));
  return new Uint8Array(digest);
}
async function transact(mode, operation) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const tx = db.transaction("cards", mode);
    const request = operation(tx.objectStore("cards"));
    tx.oncomplete = () => resolve(request?.result);
    tx.onabort = () => reject(tx.error);
  });
}
function cipher(ref, iv) {
  return {name:"AES-GCM", iv, additionalData:text.encode("semality-queue-card/v1/" + ref.cacheKey)};
}
function contentKey(ref, vault) {
  if (ref.encryptedReview) return vault?.cacheKey;
  const bytes = Uint8Array.from(ref.cacheKey.match(/../g), hex => parseInt(hex, 16));
  return crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt","decrypt"]);
}
export async function cachedCard(ref, vault, openReview) {
  if (!ref.cacheKey) return;
  const address = await slot(ref.cacheKey);
  const saved = await transact("readonly", store => store.get(address));
  if (!saved) return;
  if (saved.envelope && ref.encryptedReview && vault)
    return openReview(vault, ref, saved.envelope, saved.labelEnvelope);
  const key = await contentKey(ref, vault);
  if (!key || !saved.box) return;
  const bytes = await crypto.subtle.decrypt(cipher(ref,saved.iv), key, saved.box);
  try { return JSON.parse(new TextDecoder().decode(bytes)); }
  finally { new Uint8Array(bytes).fill(0); }
}
export async function saveCard(ref, vault, source, envelope) {
  // An inactive browser cannot guarantee a midnight cleanup.
  if (!ref.cacheKey || source.retentionDeadline) return;
  const key = await contentKey(ref, vault);
  let record;
  if (key) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const bytes = text.encode(JSON.stringify(source));
    try { record = {iv, box:await crypto.subtle.encrypt(cipher(ref,iv),key,bytes)}; }
    finally { bytes.fill(0); }
  } else if (ref.encryptedReview && envelope) {
    record = {envelope:envelope.envelope,labelEnvelope:envelope.labelEnvelope};
  } else return;
  const address = await slot(ref.cacheKey);
  await transact("readwrite", store => store.put({...record,saved:Date.now()},address));
}
export function expireOldCards() {
  return transact("readwrite", store => {
    const request = store.index("saved").openKeyCursor(IDBKeyRange.upperBound(Date.now() - 14 * 86400000));
    request.onsuccess = () => {
      const cursor = request.result;
      if (cursor) { store.delete(cursor.primaryKey); cursor.continue(); }
    };
  });
}
