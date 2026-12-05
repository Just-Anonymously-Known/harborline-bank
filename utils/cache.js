// Tiny in-memory cache with a time limit (per server process).
const store = new Map();
async function cached(key, ttlMs, loader) {
  const hit = store.get(key);
  if (hit && Date.now() - hit.at < ttlMs) return hit.value;
  const value = await loader();
  store.set(key, { at: Date.now(), value });
  if (store.size > 500) store.delete(store.keys().next().value);
  return value;
}
const forget = key => store.delete(key);
module.exports = { cached, forget };
