import { ChannelType, PermissionFlagsBits as P, type Guild, type GuildMember, type GuildBasedChannel } from "discord.js";
import { z } from "zod";

const snowflake = z.string().regex(/^\d{17,20}$/u);
const base = { guildId: snowflake, reason: z.string().trim().min(1).max(300) };
const member = { ...base, userId: snowflake };
const channel = { ...base, channelId: snowflake };
export const ModerationInputSchema = z.discriminatedUnion("action", [
  z.object({ ...member, action: z.literal("ban") }).strict(),
  z.object({ ...member, action: z.literal("unban") }).strict(),
  z.object({ ...member, action: z.literal("kick") }).strict(),
  z.object({ ...member, action: z.literal("timeout"), seconds: z.number().int().min(1).max(28 * 86400) }).strict(),
  z.object({ ...member, action: z.literal("clear_timeout") }).strict(),
  z.object({ ...member, action: z.literal("add_role"), roleId: snowflake }).strict(),
  z.object({ ...member, action: z.literal("remove_role"), roleId: snowflake }).strict(),
  z.object({ ...member, action: z.literal("set_nickname"), nickname: z.string().trim().min(1).max(32) }).strict(),
  z.object({ ...member, action: z.literal("clear_nickname") }).strict(),
  z.object({ ...channel, action: z.literal("delete_message"), messageId: snowflake }).strict(),
  z.object({ ...channel, action: z.literal("delete_messages"), messageIds: z.array(snowflake).min(2).max(100).refine((ids) => new Set(ids).size === ids.length, "Duplicate message IDs") }).strict(),
  z.object({ ...channel, action: z.literal("slowmode"), seconds: z.number().int().min(0).max(21600) }).strict(),
  z.object({ ...channel, action: z.literal("lock_channel") }).strict(),
  z.object({ ...channel, action: z.literal("unlock_channel") }).strict(),
  z.object({ ...channel, action: z.literal("lock_thread") }).strict(),
  z.object({ ...channel, action: z.literal("unlock_thread") }).strict(),
  z.object({ ...channel, action: z.literal("archive_thread") }).strict(),
  z.object({ ...channel, action: z.literal("unarchive_thread") }).strict()
]);
export type ModerationInput = z.infer<typeof ModerationInputSchema>;
export type ModerationAction = ModerationInput["action"];
export type ModerationResult = { status: string; guildId: string; userId?: string; channelId?: string; roleId?: string; messageId?: string; deletedCount?: number; seconds?: number; timedOutUntil?: string; nickname?: string | null };

const queryBase = { guildId: snowflake, limit: z.number().int().min(1).max(30).default(15) };
export const ModerationQuerySchema = z.discriminatedUnion("action", [
  z.object({ guildId: snowflake, action: z.literal("get_member"), userId: snowflake }).strict(),
  z.object({ ...queryBase, action: z.literal("list_members"), query: z.string().trim().min(1).max(100).optional(), after: snowflake.optional() }).strict(),
  z.object({ ...queryBase, action: z.literal("list_roles"), query: z.string().trim().min(1).max(100).optional(), after: snowflake.optional() }).strict(),
  z.object({ ...queryBase, action: z.literal("list_bans"), after: snowflake.optional() }).strict(),
  z.object({ ...queryBase, action: z.literal("list_messages"), channelId: snowflake, before: snowflake.optional() }).strict(),
  z.object({ ...queryBase, action: z.literal("audit_log"), before: snowflake.optional() }).strict()
]);
export type ModerationQuery = z.infer<typeof ModerationQuerySchema>;
export type ModerationQueryResult = { guildId: string; data: unknown; next?: string };

const USER = "(?:<@!?(\\d{17,20})>|(\\d{17,20}))";
const CHANNEL = "(?:<#(\\d{17,20})>|(\\d{17,20}))";
const ROLE = "(?:<@&(\\d{17,20})>|(\\d{17,20}))";
/** Only a single explicit, current Discord command can authorize a mutation. Bulk deletion is dashboard-only. */
export function explicitModerationCommand(text: string, guildId: string): ModerationInput | undefined {
  if (text.includes("\n") || text.includes("\r")) return undefined;
  const value = text.trim();
  const memberMatch = new RegExp(`^(ban|unban|kick|clear-timeout|clear-nickname)\\s+${USER}\\s+(.+)$`, "iu").exec(value);
  const timeoutMatch = new RegExp(`^timeout\\s+${USER}\\s+(\\d+)\\s+(.+)$`, "iu").exec(value);
  const roleMatch = new RegExp(`^(add-role|remove-role)\\s+${USER}\\s+${ROLE}\\s+(.+)$`, "iu").exec(value);
  const nickMatch = new RegExp(`^set-nickname\\s+${USER}\\s+"([^"\\r\\n]+)"\\s+(.+)$`, "iu").exec(value);
  const channelMatch = new RegExp(`^(lock-channel|unlock-channel|lock-thread|unlock-thread|archive-thread|unarchive-thread)\\s+${CHANNEL}\\s+(.+)$`, "iu").exec(value);
  const slowMatch = new RegExp(`^slowmode\\s+${CHANNEL}\\s+(\\d+)\\s+(.+)$`, "iu").exec(value);
  const deleteMatch = new RegExp(`^delete-message\\s+${CHANNEL}\\s+(\\d{17,20})\\s+(.+)$`, "iu").exec(value);
  let candidate: unknown;
  if (memberMatch) candidate = { guildId, action: memberMatch[1]!.toLowerCase().replaceAll("-", "_"), userId: memberMatch[2] ?? memberMatch[3], reason: memberMatch[4] };
  else if (timeoutMatch) candidate = { guildId, action: "timeout", userId: timeoutMatch[1] ?? timeoutMatch[2], seconds: Number(timeoutMatch[3]), reason: timeoutMatch[4] };
  else if (roleMatch) candidate = { guildId, action: roleMatch[1]!.toLowerCase().replaceAll("-", "_"), userId: roleMatch[2] ?? roleMatch[3], roleId: roleMatch[4] ?? roleMatch[5], reason: roleMatch[6] };
  else if (nickMatch) candidate = { guildId, action: "set_nickname", userId: nickMatch[1] ?? nickMatch[2], nickname: nickMatch[3], reason: nickMatch[4] };
  else if (channelMatch) candidate = { guildId, action: channelMatch[1]!.toLowerCase().replaceAll("-", "_"), channelId: channelMatch[2] ?? channelMatch[3], reason: channelMatch[4] };
  else if (slowMatch) candidate = { guildId, action: "slowmode", channelId: slowMatch[1] ?? slowMatch[2], seconds: Number(slowMatch[3]), reason: slowMatch[4] };
  else if (deleteMatch) candidate = { guildId, action: "delete_message", channelId: deleteMatch[1] ?? deleteMatch[2], messageId: deleteMatch[3], reason: deleteMatch[4] };
  const parsed = ModerationInputSchema.safeParse(candidate);
  return parsed.success ? parsed.data : undefined;
}

export function sameModerationTarget(left: ModerationInput, right: ModerationInput): boolean {
  // Zod supplies canonical key order for each variant. The reason always comes from the human command.
  return JSON.stringify(ModerationInputSchema.parse({ ...left, reason: "match" })) === JSON.stringify(ModerationInputSchema.parse({ ...right, reason: "match" }));
}

async function actors(guild: Guild, requesterId?: string) {
  await guild.roles.fetch();
  const house = await guild.members.fetchMe({ force: true });
  const requester = requesterId ? await guild.members.fetch({ user: requesterId, force: true }) : undefined;
  return { house, requester };
}
function requireGuildPermission(house: GuildMember, requester: GuildMember | undefined, permission: bigint, label: string) {
  if (!house.permissions.has(permission)) throw new Error(`The House bot needs ${label} in this server.`);
  if (requester && !requester.permissions.has(permission)) throw new Error(`You need Discord ${label} permission in this server.`);
}
function requireChannelPermission(ch: GuildBasedChannel, house: GuildMember, requester: GuildMember | undefined, permissions: readonly bigint[], label: string) {
  if (!ch.permissionsFor(house)?.has([...permissions])) throw new Error(`The House bot needs ${label} in this channel.`);
  if (requester && !ch.permissionsFor(requester)?.has([...permissions])) throw new Error(`You need ${label} permission in this channel.`);
  if (requester && ch.type === ChannelType.PrivateThread && !ch.permissionsFor(requester)?.has(P.ManageThreads)) throw new Error("Manage Threads is required to moderate a private thread through Norma.");
}
async function getChannel(guild: Guild, id: string) {
  const ch = await guild.channels.fetch(id, { force: true });
  if (!ch || ch.guild.id !== guild.id) throw new Error("Channel not found in this server.");
  return ch;
}
function outranks(guild: Guild, actor: GuildMember, target: GuildMember) {
  return actor.id === guild.ownerId || actor.roles.highest.comparePositionTo(target.roles.highest) > 0;
}
function briefMember(target: GuildMember) {
  return { userId: target.id, username: target.user.username, displayName: target.displayName, bot: target.user.bot, roleIds: [...target.roles.cache.keys()].filter((id) => id !== target.guild.id).slice(0, 30), timedOutUntil: target.communicationDisabledUntil?.toISOString() ?? null };
}

/** Fresh Discord permissions and roles, never model asserted. All writes are single exact targets except confirmed bulk message deletion. */
export async function moderateGuildMember(guild: Guild, input: ModerationInput, requesterId?: string): Promise<ModerationResult> {
  if (guild.id !== input.guildId) throw new Error("Wrong Discord server.");
  const { house, requester } = await actors(guild, requesterId);
  const reason = `Discord Waifus / Norma (${requesterId ? `requested by ${requesterId}` : "dashboard-confirmed"}): ${input.reason}`;
  const result = { guildId: input.guildId };
  if ("userId" in input) {
    const permission = input.action === "ban" || input.action === "unban" ? [P.BanMembers, "Ban Members"] as const
      : input.action === "kick" ? [P.KickMembers, "Kick Members"] as const
      : input.action === "timeout" || input.action === "clear_timeout" ? [P.ModerateMembers, "Moderate Members"] as const
      : input.action === "add_role" || input.action === "remove_role" ? [P.ManageRoles, "Manage Roles"] as const
      : [P.ManageNicknames, "Manage Nicknames"] as const;
    requireGuildPermission(house, requester, permission[0], permission[1]);
    if (input.userId === guild.ownerId || input.userId === house.id || input.userId === requesterId) throw new Error("Cannot moderate the server owner, House bot or requesting user.");
    const memberResult = { ...result, userId: input.userId };
    if (input.action === "unban") {
      await guild.bans.fetch({ user: input.userId, force: true });
      await guild.bans.remove(input.userId, reason);
      return { ...memberResult, status: "unbanned" };
    }
    const target = await guild.members.fetch({ user: input.userId, force: true });
    if (requester && !outranks(guild, requester, target)) throw new Error("You cannot moderate this member because their role is equal to or above yours.");
    switch (input.action) {
      case "ban":
        if (!target.bannable) throw new Error("The House bot cannot ban this member (Discord role hierarchy).");
        await guild.members.ban(input.userId, { reason, deleteMessageSeconds: 0 });
        return { ...memberResult, status: "banned" };
      case "kick":
        if (!target.kickable) throw new Error("The House bot cannot kick this member (Discord role hierarchy).");
        await target.kick(reason);
        return { ...memberResult, status: "kicked" };
      case "timeout": case "clear_timeout": {
        if (!target.moderatable) throw new Error("The House bot cannot timeout this member (Discord role hierarchy or administrator).");
        const seconds = input.action === "timeout" ? input.seconds : 0;
        const updated = await target.timeout(seconds ? seconds * 1000 : null, reason);
        return { ...memberResult, status: seconds ? "timed_out" : "timeout_cleared", seconds,
          ...(seconds ? { timedOutUntil: updated?.communicationDisabledUntil?.toISOString() ?? new Date(Date.now() + seconds * 1000).toISOString() } : {}) };
      }
      case "add_role": case "remove_role": {
        if (!target.manageable) throw new Error("The House bot cannot manage this member (Discord role hierarchy).");
        const role = await guild.roles.fetch(input.roleId, { force: true });
        if (!role || role.id === guild.id || role.managed || !role.editable) throw new Error("Role is missing, managed, or above the House bot.");
        if (requester && requester.id !== guild.ownerId && (requester.roles.highest.comparePositionTo(role) <= 0 || !requester.permissions.has(role.permissions))) throw new Error("You cannot manage a role above yours or containing permissions you do not have.");
        if (input.action === "add_role" && !house.permissions.has(role.permissions)) throw new Error("The House bot cannot grant permissions it does not have.");
        if (input.action === "add_role") await target.roles.add(role, reason);
        else await target.roles.remove(role, reason);
        return { ...memberResult, status: input.action === "add_role" ? "role_added" : "role_removed", roleId: role.id };
      }
      case "set_nickname": case "clear_nickname": {
        if (!target.manageable) throw new Error("The House bot cannot manage this member (Discord role hierarchy).");
        const nickname = input.action === "set_nickname" ? input.nickname : null;
        await target.setNickname(nickname, reason);
        return { ...memberResult, status: "nickname_changed", nickname };
      }
    }
  } else {
    const ch = await getChannel(guild, input.channelId);
    const channelResult = { ...result, channelId: ch.id };
    switch (input.action) {
      case "delete_message": case "delete_messages": {
        requireChannelPermission(ch, house, requester, [P.ViewChannel, P.ReadMessageHistory, P.ManageMessages], "View Channel, Read Message History and Manage Messages");
        if (!ch.isTextBased() || !ch.messages) throw new Error("This channel does not contain messages.");
        if (input.action === "delete_message") {
          const message = await ch.messages.fetch({ message: input.messageId, force: true });
          await message.delete();
          return { ...channelResult, status: "message_deleted", messageId: message.id };
        }
        if (requester) throw new Error("Bulk deletion requires a dashboard confirmation.");
        // Exact IDs; fail before writing if any is missing or too old for Discord bulk deletion.
        const messages = await Promise.all(input.messageIds.map((id) => ch.messages.fetch({ message: id, force: true })));
        if (messages.some((message) => Date.now() - message.createdTimestamp >= 14 * 86400_000)) throw new Error("Bulk deletion requires messages less than 14 days old. Delete older messages individually.");
        if (!("bulkDelete" in ch)) throw new Error("This channel cannot bulk delete messages.");
        const deleted = await ch.bulkDelete(input.messageIds, false);
        // Discord bulk delete returns IDs rather than a confirmed per-message receipt in some versions.
        return { ...channelResult, status: "messages_deleted", deletedCount: deleted.size };
      }
      case "slowmode": {
        requireChannelPermission(ch, house, requester, [P.ViewChannel, ch.isThread() ? P.ManageThreads : P.ManageChannels], "View Channel and Manage Channels/Threads");
        if (!("setRateLimitPerUser" in ch)) throw new Error("This channel does not support slowmode.");
        await ch.setRateLimitPerUser(input.seconds, reason);
        return { ...channelResult, status: "slowmode_changed", seconds: input.seconds };
      }
      case "lock_channel": case "unlock_channel": {
        requireChannelPermission(ch, house, requester, [P.ViewChannel, P.ManageChannels, P.ManageRoles], "View Channel, Manage Channels and Manage Roles");
        if (ch.isThread() || !("permissionOverwrites" in ch) || !ch.isTextBased()) throw new Error("Use thread moderation for threads, or choose a text channel.");
        // Deny or clear only @everyone's SendMessages bit. Never grant access or alter existing role overrides.
        if (input.action === "unlock_channel" && !ch.permissionOverwrites.cache.get(guild.id)?.deny.has(P.SendMessages)) throw new Error("No explicit @everyone Send Messages deny to clear.");
        await ch.permissionOverwrites.edit(guild.roles.everyone, { SendMessages: input.action === "lock_channel" ? false : null }, { reason });
        return { ...channelResult, status: input.action === "lock_channel" ? "everyone_send_denied" : "everyone_send_deny_cleared" };
      }
      case "lock_thread": case "unlock_thread": case "archive_thread": case "unarchive_thread": {
        if (!ch.isThread()) throw new Error("Choose a thread in this server.");
        requireChannelPermission(ch, house, requester, [P.ViewChannel, P.ManageThreads], "View Channel and Manage Threads");
        if (input.action === "lock_thread" || input.action === "unlock_thread") await ch.setLocked(input.action === "lock_thread", reason);
        else await ch.setArchived(input.action === "archive_thread", reason);
        return { ...channelResult, status: input.action };
      }
    }
  }
}

export async function readGuildModeration(guild: Guild, input: ModerationQuery, requesterId?: string): Promise<ModerationQueryResult> {
  if (guild.id !== input.guildId) throw new Error("Wrong Discord server.");
  const { house, requester } = await actors(guild, requesterId);
  const out = (data: unknown, next?: string) => ({ guildId: guild.id, data, ...(next ? { next } : {}) });
  // Keep whole JSON records below the assistant's tool-result budget. Advance the cursor only
  // past the last returned record, never past rows we had to omit for size.
  const page = <T>(rows: T[], key: (row: T) => string, more: boolean) => {
    const kept: T[] = [];
    for (const row of rows) {
      if (JSON.stringify([...kept, row]).length > 4800) break;
      kept.push(row);
    }
    const last = kept.at(-1);
    return out(kept, last && (more || kept.length < rows.length) ? key(last) : undefined);
  };
  switch (input.action) {
    case "list_bans": {
      requireGuildPermission(house, requester, P.BanMembers, "Ban Members");
      const bans = await guild.bans.fetch({ limit: input.limit, after: input.after, cache: false });
      return page([...bans.values()].map((ban) => ({ userId: ban.user.id, username: ban.user.username, reason: ban.reason?.slice(0, 200) })), (row) => row.userId, bans.size === input.limit);
    }
    case "audit_log": {
      requireGuildPermission(house, requester, P.ViewAuditLog, "View Audit Log");
      const log = await guild.fetchAuditLogs({ limit: input.limit, before: input.before });
      return page([...log.entries.values()].map((entry) => ({ id: entry.id, action: entry.action, targetId: entry.targetId, executorId: entry.executorId, reason: entry.reason?.slice(0, 160), createdAt: new Date(entry.createdTimestamp).toISOString() })), (row) => row.id, log.entries.size === input.limit);
    }
    case "list_messages": {
      const ch = await getChannel(guild, input.channelId);
      requireChannelPermission(ch, house, requester, [P.ViewChannel, P.ReadMessageHistory, P.ManageMessages], "View Channel, Read Message History and Manage Messages");
      if (!ch.isTextBased() || !ch.messages) throw new Error("This channel does not contain messages.");
      const messages = await ch.messages.fetch({ limit: input.limit, before: input.before, cache: false });
      return page([...messages.values()].map((message) => ({ messageId: message.id, userId: message.author.id, content: message.content.slice(0, 300), createdAt: message.createdAt.toISOString() })), (row) => row.messageId, messages.size === input.limit);
    }
    case "get_member": case "list_members": case "list_roles": {
      if (requester && ![P.BanMembers, P.KickMembers, P.ModerateMembers, P.ManageRoles, P.ManageNicknames, P.ManageMessages, P.ManageChannels, P.ManageThreads, P.ViewAuditLog].some((p) => requester.permissions.has(p))) throw new Error("You need a Discord moderation permission to inspect this directory.");
      if (input.action === "get_member") return out(briefMember(await guild.members.fetch({ user: input.userId, force: true })));
      if (input.action === "list_roles") {
        const roles = [...(await guild.roles.fetch()).values()].filter((role) => !input.query || role.name.toLowerCase().includes(input.query.toLowerCase())).sort((a, b) => b.comparePositionTo(a));
        const start = input.after ? roles.findIndex((role) => role.id === input.after) + 1 : 0;
        if (input.after && start === 0) throw new Error("Role pagination cursor not found in this result set.");
        return page(roles.slice(start, start + input.limit).map((role) => ({ roleId: role.id, name: role.name, position: role.position, managed: role.managed, permissions: role.permissions.bitfield.toString() })), (row) => row.roleId, start + input.limit < roles.length);
      }
      if (input.query && input.after) throw new Error("Use either a name search or an after cursor, not both.");
      const members = input.query ? await guild.members.search({ query: input.query, limit: input.limit, cache: false }) : await guild.members.list({ limit: input.limit, after: input.after, cache: false });
      const result = page([...members.values()].map(briefMember), (row) => row.userId, !input.query && members.size === input.limit);
      return input.query ? out(result.data) : result;
    }
  }
}
