import { createOfflineHandler, createOfflineStorage } from './offline_handler.js';

export const RECENT_MAIL_LIMIT = 50;
export const MAIL_CACHE_BYTES = 32 * 1024 * 1024;
const rejected = status => [103, 401, 403, 800, 801, 802].includes(status);
const unavailable = () => ({ status: 503, payload: {
  msg: 'This message is not downloaded. Connect to your server to open it.'
}, offline: { miss: true } });

// Product policy lives here; encryption, session scoping and bounded storage are
// shared with the portal cache. No auth token or mail is stored as plaintext.
export function createRecentMailCache({ store, request: transport, context,
  validateSession = async () => {}, makeReactive = value => value,
  cryptoApi = globalThis.crypto, storage = createOfflineStorage({
    name: 'coremx-recent-mail-v1', maxEntries: 180, maxBytes: MAIL_CACHE_BYTES
  }), status = {} }) {
  let epoch = 0, blocked = false, lastMailboxes = null, bootstrapPending, bootstrapId, bootstrapSavedAt = 0;
  const jobs = new Map(), prepared = new Map();
  Object.assign(status, { serving: false, savedAt: 0, preparing: false });
  const scope = () => JSON.stringify([store.token, context(), epoch]);
  const online = () => globalThis.navigator?.onLine !== false && store.websocketConnected;
  const canRead = options => options.handle === 'list' || options.handle === 'mail.overview'
    || options.handle === 'mail.list' || options.handle === 'mail.read' && options.data?.peek === true;
  function handler(generation, storagePriority) {
    return createOfflineHandler({ storage, cryptoApi, makeReactive, storagePriority, store: {
      get token() { return store.token; },
      get offlineCacheEnabled() { return !blocked && store.offlineCacheEnabled && !store.thisdevice?.user?.impersonate_eguid && generation === epoch; }
    } });
  }
  let cache = handler(epoch, 1), bodies = handler(epoch, 0);
  function wire(operation, data = {}) {
    const ctx = context();
    if (operation === 'mail.list') data = { query: '', starred: false, unread: false,
      offset: 0, limit: RECENT_MAIL_LIMIT, ...data };
    return { Controller: '__coremx_recent_mail', authtoken: store.token, sessiontoken: ctx.sessiontoken,
      Payload: { handle: 'list', data: { operation, data, company: ctx.company || null } } };
  }
  async function clear() {
    const generation = ++epoch;
    blocked = true;
    cache = handler(epoch, 1); bodies = handler(epoch, 0);
    lastMailboxes = null;
    bootstrapId = null;
    jobs.clear(); prepared.clear();
    Object.assign(status, { serving: false, savedAt: 0, preparing: false });
    let timer;
    try {
      await Promise.race([storage.clear(), new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Could not clear saved mail')), 1500);
      })]);
      if (epoch === generation) blocked = false;
    } finally { clearTimeout(timer); }
  }
  async function live(options, started) {
    if (globalThis.navigator?.onLine === false) throw new Error('Server is offline');
    if (store.offlineSession) await validateSession(true);
    if (scope() !== started || store.offlineSession) throw new Error('Session needs validation');
    const result = await transport({ Controller: 'coremx', ...options,
      networkOnly: true, suppressAlerts: true });
    if (scope() !== started) throw new Error('Account changed');
    return result;
  }
  function record(result) {
    if (result?.offline?.cached) {
      status.serving = true;
      status.savedAt = result.offline.savedAt;
    }
  }
  async function saveBootstrap(started) {
    if (bootstrapPending) return bootstrapPending;
    if (!store.thisdevice?.user?.eguid || !lastMailboxes || !store.token || !online()) return;
    const user = store.thisdevice.user;
    const snapshot = { status: 100, payload: { user: { eguid: user.eguid, name: user.name },
      mailboxes: lastMailboxes } };
    const id = JSON.stringify([started, snapshot]);
    if (bootstrapId === id && Date.now() - bootstrapSavedAt < 86400000) return;
    bootstrapPending = (async () => {
      if (scope() !== started) return;
      await cache(wire('bootstrap'), async () => snapshot, { networkOnly: true });
      if (scope() === started) { bootstrapId = id; bootstrapSavedAt = Date.now(); }
    })().finally(() => { bootstrapPending = null; });
    return bootstrapPending;
  }
  async function request(options) {
    const started = scope();
    if (!canRead(options)) {
      if (!online() || store.offlineSession) return { status: 503, payload: {
        msg: 'Connect to your server before changing mail or downloading attachments.'
      } };
      const result = await live(options, started);
      if (rejected(result?.status)) { await clear(); return result; }
      // Read/star flags do not change cached bodies. Destructive/content changes
      // discard snapshots so deleted/moved/edited mail is not restored offline.
      const flag = options.handle === 'mail.mutate' && ['read', 'star'].includes(options.data?.action);
      const changesMail = ['mail.mutate', 'mail.draft', 'mail.send', 'mail.folder'].includes(options.handle);
      if (result?.status === 100 && changesMail && !flag) await clear();
      if (result?.status === 100 && options.handle === 'mail.preferences') {
        await request({ handle: 'mail.overview', data: { mailbox: options.data.mailbox }, networkOnly: true });
      }
      return result;
    }
    const activeCache = options.handle === 'mail.read' ? bodies : cache;
    const key = wire(options.handle, options.data);
    const update = fresh => {
      if (scope() !== started) return;
      if (rejected(fresh?.status)) {
        void clear().catch(() => {});
        options.onUpdate?.(fresh);
        return;
      }
      if (fresh?.status === 100) {
        status.serving = false;
        if (options.handle === 'list') lastMailboxes = fresh.payload;
        void saveBootstrap(started).catch(() => {});
      }
      options.onUpdate?.(fresh);
    };
    const result = await activeCache(key, async () => {
      const fresh = await live(options, started);
      if (fresh?.status !== 100) await activeCache(key, async () => null, { forget: true });
      if (scope() === started && fresh?.status === 100 && options.handle === 'list') lastMailboxes = fresh.payload;
      return fresh;
    }, { networkOnly: options.networkOnly === true, cacheOnly: options.cacheOnly === true, onUpdate: update });
    if (scope() !== started) return unavailable();
    if (rejected(result?.status)) { await clear(); return result; }
    if (!options.cacheOnly) record(result);
    if (result?.status === 100 && !result.offline && !options.cacheOnly) {
      status.serving = false;
      await saveBootstrap(started);
    }
    if (result?.offline?.miss) return unavailable();
    return result;
  }
  async function prepare(mailbox, folder) {
    if (!mailbox || !folder || !store.token || !store.offlineCacheEnabled || !online()
      || store.offlineSession || store.thisdevice?.user?.impersonate_eguid) return;
    const started = scope(), id = JSON.stringify([started, mailbox]);
    if (jobs.has(id)) return jobs.get(id);
    if (Date.now() - (prepared.get(id) || 0) < 60000) return;
    const job = (async () => {
      status.preparing = true;
      // Refresh mailbox membership as well, so a fresh offline startup has a
      // verified account snapshot even after an earlier cache invalidation.
      await request({ handle: 'list', data: {}, networkOnly: true });
      if (scope() !== started) return;
      await request({ handle: 'mail.overview', data: { mailbox }, networkOnly: true });
      const recent = await request({ handle: 'mail.list', data: { mailbox, folder }, networkOnly: true });
      if (recent?.status !== 100 || scope() !== started) return;
      const items = recent.payload.items.filter(item => !item.draft && !item.queued).slice(0, RECENT_MAIL_LIMIT);
      let next = 0;
      async function download() {
        while (next < items.length && online() && scope() === started) {
          const item = items[next++];
          const options = { handle: 'mail.read', data: { mailbox, id: item.id, peek: true } };
          const cached = await request({ ...options, cacheOnly: true });
          if (cached?.status === 100 && cached.payload.revision === item.revision) continue;
          await request({ ...options, networkOnly: true });
        }
      }
      await Promise.all([download(), download()]);
      if (scope() === started) prepared.set(id, Date.now());
    })().catch(() => { /* Mail remains usable if quota or background requests fail. */ })
      .finally(() => {
        if (jobs.get(id) === job) jobs.delete(id);
        status.preparing = jobs.size > 0;
      });
    jobs.set(id, job);
    return job;
  }
  async function restore() {
    const started = scope();
    if (!store.token || !store.offlineCacheEnabled || store.thisdevice?.user?.impersonate_eguid) return false;
    const snapshot = await cache(wire('bootstrap'), async () => null, { cacheOnly: true });
    const mailboxes = snapshot?.payload?.mailboxes;
    const boxes = mailboxes?.ownedMailboxes || mailboxes?.mailboxes;
    if (!snapshot?.payload?.user?.eguid || !Array.isArray(boxes) || !boxes.length) return false;
    const overview = await request({ handle: 'mail.overview', data: { mailbox: boxes[0].id }, cacheOnly: true });
    const folder = overview?.payload?.folders?.find(item => item.type === 2)?.id;
    if (!folder) return false;
    const list = await request({ handle: 'mail.list', data: { mailbox: boxes[0].id, folder }, cacheOnly: true });
    if (list?.status !== 100 || scope() !== started) return false;
    store.thisdevice = { ...store.thisdevice, user: snapshot.payload.user, loaded: true };
    store.offlineSession = true;
    record(snapshot);
    return true;
  }
  return { request, prepare, restore, clear, status, online };
}
