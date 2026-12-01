/**
 * Minimal Connect HTTP+JSON client for Antigravity's ConversationService.
 * Uses ANTIGRAVITY_LS_ADDRESS and ANTIGRAVITY_CSRF_TOKEN inherited from agy.
 */

export class AgyConversationClient {
  constructor(env = process.env, fetchImpl = globalThis.fetch) {
    this.address = env.ANTIGRAVITY_LS_ADDRESS?.trim() || "";
    this.csrfToken = env.ANTIGRAVITY_CSRF_TOKEN?.trim() || "";
    this.fetch = fetchImpl;
  }

  get available() {
    return Boolean(this.address && this.csrfToken && this.fetch);
  }

  async call(method, body, signal) {
    if (!this.available) return null;
    const url = `http://${this.address}/product.v1.ConversationService/${method}`;
    const response = await this.fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
        "x-antigravity-csrf-token": this.csrfToken,
      },
      body: JSON.stringify(body),
      signal,
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      throw new Error(`ConversationService.${method} failed (${response.status}): ${detail.trim()}`);
    }
    const text = await response.text();
    if (!text.trim()) return {};
    return JSON.parse(text);
  }

  async getConversation(conversationId, signal) {
    if (!this.available || !conversationId) return null;
    return this.call("GetConversation", { conversationId }, signal);
  }

  async syncTitle(conversationId, title, signal) {
    if (!this.available || !conversationId) return false;
    const desired = typeof title === "string" ? title.trim() : "";
    if (!desired) return false;
    const current = await this.getConversation(conversationId, signal);
    const existing = current?.annotations?.title?.trim?.() ?? "";
    if (existing === desired) return false;
    await this.call(
      "UpdateConversation",
      {
        conversationId,
        annotations: { title: desired },
      },
      signal
    );
    return true;
  }

  async deleteConversation(conversationId, signal) {
    if (!this.available || !conversationId) return false;
    await this.call("DeleteConversation", { conversationId }, signal);
    return true;
  }
}
