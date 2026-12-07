// The wake router (Living cast spec §4.4, §38): every wake candidate passes the guards in order —
//
//   1. paused server or app: drop
//   2. DM rate limit: a limited user's DM wake is dropped; the fixed limit notice goes out once per
//      limited period (no model call)
//   3. per-user wake limit (guilds): past `life.maxWakesPerUserPerHour`, the wake becomes one
//      "+N more from Kevin" line that rides along with her next turn
//   (4. sleep and 4b. busy holds are gone with her bed time and her day file, §38: she is
//      reachable at any hour)
//   5. daily budget: defer until she is under budget again (her next local day)
//   6. room loop guard (`life.maxWaifuTriggeredTurns`, off by default): waifu-authored messages stop
//      producing wakes in a place after that many since the last human message there
//
// `owner` and `moderation` wakes skip 3–6. Admitted wakes go to her persistent queue and poke her life.

import { readFile } from "node:fs/promises";
import path from "node:path";
import { assessDmLimit, limitNoticeDue, renderLimitNotice } from "../orchestration/dm/rateLimit.js";
import { readDmLimit, updateDmLimit } from "../orchestration/dm/dmStore.js";
import { readWaifu, channelHasWaifus } from "../orchestration/stores/config.js";
import { withThreadChannels } from "../orchestration/stores/threads.js";
import { parseConversationKey } from "../orchestration/context/keys.js";
import { ServerConfigSchema, type ServerConfig, type WaifuConfig } from "../shared/schemas/domain.js";
import type { Wake } from "../shared/schemas/life.js";
import { assignConversationRefs } from "../discord/refStore.js";
import type { DailyCost } from "./budget.js";
import type { LifeDeps } from "./deps.js";
import { admitUserWake, deferWake, enqueueWake, isBudgetExemptWake } from "./wakeQueue.js";

export const STAGGER_MAX_MS = 20_000;
const MAX_AUTO_IDS = 50;

/** Reasons guard 3 counts (direct and detector wakes from a person). */
const USER_LIMITED = new Set(["mention", "name", "role", "everyone", "detector"]);

export type RouteContext = {
  guildId?: string;
  /** A DM wake: the user and their name. */
  dmUserId?: string;
  /** Delay the wake by a random 0–20 s (several waifus woken by one @everyone / role ping). */
  stagger?: boolean;
};

export type RouteOutcome = "queued" | "deferred" | "quiet" | "dropped";

/**
 * §4.4 guard 6: waifu-authored messages per place since the last human message there. Each message
 * counts once, however many waifus it wakes (review M16): one exchange between two waifus is one
 * step of the loop, not one per waifu.
 */
export class LoopGuard {
  private readonly messages = new Map<string, Set<string>>();

  human(placeKey: string): void {
    this.messages.delete(placeKey);
  }

  /** May this waifu-authored message still wake someone? (It may when it already counts.) */
  allowed(placeKey: string, max: number, messageId?: string): boolean {
    if (max <= 0) return true;
    const counted = this.messages.get(placeKey);
    if (messageId && counted?.has(messageId)) return true;
    return (counted?.size ?? 0) < max;
  }

  count(placeKey: string, messageId?: string): void {
    let counted = this.messages.get(placeKey);
    if (!counted) this.messages.set(placeKey, (counted = new Set()));
    counted.add(messageId ?? `wake-${counted.size}`);
  }
}

export type WakeRouterOptions = {
  deps: LifeDeps;
  cost: DailyCost;
  poke: (waifuId: string) => void;
  loopGuard?: LoopGuard;
};

export class WakeRouter {
  readonly loopGuard: LoopGuard;
  /** Staggered wakes waiting on their timers, with the resolver that ends them on close. */
  private readonly timers = new Map<ReturnType<typeof setTimeout>, () => void>();
  private closed = false;

  constructor(private readonly o: WakeRouterOptions) {
    this.loopGuard = o.loopGuard ?? new LoopGuard();
  }

  close(): void {
    this.closed = true;
    for (const [timer, drop] of this.timers) {
      clearTimeout(timer);
      drop();
    }
    this.timers.clear();
  }

  /** Routes one wake for one waifu; with `stagger`, after a random 0–20 s delay. */
  route(waifuId: string, wake: Wake, context: RouteContext = {}): Promise<RouteOutcome> {
    if (context.stagger) {
      const delay = Math.floor(this.o.deps.random() * STAGGER_MAX_MS);
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          this.timers.delete(timer);
          if (this.closed) return resolve("dropped");
          this.routeNow(waifuId, wake, context).then(resolve, () => resolve("dropped"));
        }, delay);
        timer.unref?.();
        this.timers.set(timer, () => resolve("dropped"));
      });
    }
    return this.routeNow(waifuId, wake, context);
  }

  private async serverOf(guildId: string): Promise<ServerConfig | undefined> {
    try {
      const raw = await readFile(this.o.deps.storage.dataPath(path.join("user", "servers", guildId, "server.json")), "utf8");
      return ServerConfigSchema.parse(JSON.parse(raw));
    } catch {
      return undefined;
    }
  }

  async routeNow(waifuId: string, wake: Wake, context: RouteContext = {}): Promise<RouteOutcome> {
    const deps = this.o.deps;
    const now = deps.now();
    // 1. paused
    if (deps.isPaused()) return "dropped";
    const server = context.guildId ? await this.serverOf(context.guildId) : undefined;
    if (server?.paused) return "dropped";
    const waifu = await readWaifu(deps.storage, waifuId).catch(() => undefined);
    if (!waifu?.enabled || !waifu.botId) return "dropped";
    // Room chatter/direct wakes may wait on debounce, a detector answer or stagger. Re-check
    // actual bot access at admission so a ban, timeout or denied permission during that wait
    // cannot wake her. Explicit owner/wakeup watches retain their separate semantics.
    const place = wake.placeKey ? parseConversationKey(wake.placeKey) : undefined;
    if (USER_LIMITED.has(wake.reason) && place?.kind === "guild") {
      const current = context.guildId === place.guildId ? server : await this.serverOf(place.guildId);
      if (!current || current.paused) return "dropped";
      const channel = (await withThreadChannels(deps.storage, current)).channels[place.channelId];
      if (!channelHasWaifus(channel) || !channel.enabledWaifuIds?.includes(waifuId)) return "dropped";
      if (deps.discord()?.canPost?.({ botId: waifu.botId, guildId: place.guildId, channelId: place.channelId }) !== true) return "dropped";
    }
    // 2. DM rate limit
    if (wake.reason === "dm" && context.dmUserId) {
      const limits = await readDmLimit(deps.storage, context.dmUserId, waifuId);
      const assessment = assessDmLimit(limits.replyTimestamps, waifu.dm.rateLimit, now);
      if (assessment.limited) {
        if (waifu.dm.notifyWhenLimited && limitNoticeDue(assessment, limits.limitNoticeSentAt)) {
          const text = renderLimitNotice(waifu.dm.limitNotice, { name: waifu.name, user: wake.fromName ?? "you", freesAt: assessment.freesAt, now });
          await this.sendAutoNotice(waifu, context.dmUserId, text, (current, messageId) => ({
            ...current,
            limitNoticeSentAt: now.toISOString(),
            autoMessageIds: [...current.autoMessageIds, messageId].slice(-MAX_AUTO_IDS)
          }));
        }
        return "dropped";
      }
    }
    if (isBudgetExemptWake(wake)) return this.admit(waifuId, wake);
    // 3. per-user wake limit (guilds)
    if (context.guildId && wake.fromUserId && USER_LIMITED.has(wake.reason)) {
      const admitted = await admitUserWake(deps.storage, waifuId, {
        userId: wake.fromUserId,
        name: wake.fromName ?? "someone",
        ...(wake.placeKey ? { placeKey: wake.placeKey } : {}),
        max: deps.config().life.maxWakesPerUserPerHour,
        now
      });
      if (!admitted) return "quiet";
    }
    // 5. daily budget
    const budget = waifu.life.dailyBudgetUsd;
    if (budget !== null && budget !== undefined && (await this.o.cost.today(waifuId, now)) >= budget) {
      await deferWake(deps.storage, waifuId, wake, now);
      return "deferred";
    }
    // 6. room loop guard
    if (wake.waifuAuthored && wake.placeKey) {
      const max = deps.config().life.maxWaifuTriggeredTurns;
      if (!this.loopGuard.allowed(wake.placeKey, max, wake.messageId)) return "dropped";
      if (max > 0) this.loopGuard.count(wake.placeKey, wake.messageId);
    }
    return this.admit(waifuId, wake);
  }

  private async admit(waifuId: string, wake: Wake): Promise<RouteOutcome> {
    await enqueueWake(this.o.deps.storage, waifuId, wake);
    this.o.poke(waifuId);
    return "queued";
  }

  /** A fixed automatic DM (no model call, not counted by the rate limit), rendered `[auto] …` for her. */
  private async sendAutoNotice(
    waifu: WaifuConfig,
    userId: string,
    text: string,
    record: (current: Awaited<ReturnType<typeof readDmLimit>>, messageId: string) => Awaited<ReturnType<typeof readDmLimit>>
  ): Promise<void> {
    const deps = this.o.deps;
    const discord = deps.discord();
    if (!discord?.sendDirectMessage || !text) return;
    try {
      const { messageId } = await discord.sendDirectMessage({ waifuId: waifu.id, userId, content: text });
      await updateDmLimit(deps.storage, userId, waifu.id, (current) => record(current, messageId));
      await assignConversationRefs(deps.storage, `dm_${userId}_${waifu.id}` as never, [messageId], deps.now()).catch(() => undefined);
      deps.logger.info("Life automatic DM notice sent", { category: "life", waifuId: waifu.id });
    } catch (error) {
      deps.logger.warn("Life automatic DM notice failed", { waifuId: waifu.id, message: error instanceof Error ? error.message : String(error) });
    }
  }
}
