import { DurableObject } from 'cloudflare:workers';

// Singleton: config, wizard draft, library cache, active room pointer,
// login attempts, saved subtitle choices, extracted subtitles.
export class AppDO extends DurableObject {
  async getConfig() { return (await this.ctx.storage.get('config')) || null; }
  async setConfig(config) { await this.ctx.storage.put('config', config); }
  async getDraft() { return (await this.ctx.storage.get('draft')) || null; }
  async setDraft(draft) {
    if (draft) await this.ctx.storage.put('draft', draft);
    else await this.ctx.storage.delete('draft');
  }
  async getLibrary() { return (await this.ctx.storage.get('library')) || null; }
  async setLibrary(library) { await this.ctx.storage.put('library', library); }
  async getActiveRoom() { return (await this.ctx.storage.get('activeRoom')) || null; }
  async setActiveRoom(room) {
    if (room) await this.ctx.storage.put('activeRoom', room);
    else await this.ctx.storage.delete('activeRoom');
  }
  async getChoices() { return (await this.ctx.storage.get('choices')) || {}; }
  async setChoice(titleId, subtitleId) {
    const choices = await this.getChoices();
    if (subtitleId) choices[titleId] = subtitleId;
    else delete choices[titleId];
    await this.ctx.storage.put('choices', choices);
  }
  // Extracted subtitles: metadata and text stored apart so listing the
  // library never loads every subtitle text. Legacy single-object storage
  // is migrated on first touch.
  async #extractedMeta() {
    let meta = await this.ctx.storage.get('extractedMeta');
    if (!meta) {
      meta = {};
      const legacy = (await this.ctx.storage.get('extracted')) || {};
      for (const item of Object.values(legacy)) {
        const { text, ...rest } = item;
        meta[item.id] = rest;
        await this.ctx.storage.put('extractedText:' + item.id, text);
      }
      await this.ctx.storage.put('extractedMeta', meta);
      await this.ctx.storage.delete('extracted');
    }
    return meta;
  }
  async listExtracted() {
    return Object.values(await this.#extractedMeta());
  }
  async getExtracted(id) {
    const meta = (await this.#extractedMeta())[id];
    if (!meta) return null;
    const text = await this.ctx.storage.get('extractedText:' + id);
    return text == null ? null : { ...meta, text };
  }
  async putExtracted(item) {
    const meta = await this.#extractedMeta();
    const { text, ...rest } = item;
    meta[item.id] = rest;
    await this.ctx.storage.put('extractedMeta', meta);
    await this.ctx.storage.put('extractedText:' + item.id, text);
  }
  async deleteExtracted(id) {
    const meta = await this.#extractedMeta();
    delete meta[id];
    await this.ctx.storage.put('extractedMeta', meta);
    await this.ctx.storage.delete('extractedText:' + id);
  }
  // Returns {blocked, retryAfterSec}. 5 failures / 15 min per key.
  async loginAttempt(key, success) {
    const storeKey = 'attempts:' + key;
    const now = Date.now();
    let rec = (await this.ctx.storage.get(storeKey)) || { count: 0, until: 0, windowStart: now };
    if (success) {
      await this.ctx.storage.delete(storeKey);
      return { blocked: false };
    }
    if (rec.until > now) return { blocked: true, retryAfterSec: Math.ceil((rec.until - now) / 1000) };
    if (now - rec.windowStart > 15 * 60_000) rec = { count: 0, until: 0, windowStart: now };
    rec.count += 1;
    if (rec.count >= 5) rec.until = now + 15 * 60_000;
    await this.ctx.storage.put(storeKey, rec);
    return rec.until > now
      ? { blocked: true, retryAfterSec: Math.ceil((rec.until - now) / 1000) }
      : { blocked: false, remaining: 5 - rec.count };
  }
  async loginBlocked(key) {
    const rec = await this.ctx.storage.get('attempts:' + key);
    if (rec?.until > Date.now()) return Math.ceil((rec.until - Date.now()) / 1000);
    return 0;
  }
  async resetAll() { await this.ctx.storage.deleteAll(); }
}
