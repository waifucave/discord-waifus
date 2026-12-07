import { ChannelType, Collection, type Guild, PermissionFlagsBits } from "discord.js";
import { describe, expect, it, vi } from "vitest";
import { explicitModerationCommand, moderateGuildMember, readGuildModeration, sameModerationTarget, ModerationInputSchema, type ModerationInput } from "../src/discord/moderation.js";

const guildId = "100000000000000001";
const requesterId = "100000000000000002";
const userId = "100000000000000003";
const ownerId = "100000000000000004";
const houseId = "100000000000000005";
const input: ModerationInput = { guildId, userId, reason: "Spam", action: "ban" };

function fakeGuild(options: { houseAllowed?: boolean; requesterAllowed?: boolean; hierarchy?: number; bannable?: boolean } = {}) {
  const house = { id: houseId, permissions: { has: vi.fn(() => options.houseAllowed ?? true) } };
  const requester = { id: requesterId, permissions: { has: vi.fn(() => options.requesterAllowed ?? true) }, roles: { highest: { comparePositionTo: () => options.hierarchy ?? 1 } } };
  const target = { id: userId, bannable: options.bannable ?? true, kickable: options.bannable ?? true, moderatable: options.bannable ?? true, manageable: options.bannable ?? true,
    roles: { highest: {}, add: vi.fn(async () => undefined), remove: vi.fn(async () => undefined) }, kick: vi.fn(async () => undefined), timeout: vi.fn(async () => undefined), setNickname: vi.fn(async () => undefined),
    user: { username: "Target", bot: false }, displayName: "Target", communicationDisabledUntil: null };
  const members = { fetchMe: vi.fn(async () => house), fetch: vi.fn(async ({ user }) => user === requesterId ? requester : target), ban: vi.fn(async () => undefined) };
  const bans = { fetch: vi.fn(async () => ({ user: { id: userId } })), remove: vi.fn(async () => undefined) };
  const roleId = "100000000000000006";
  const role = { id: roleId, managed: false, editable: true, permissions: { bitfield: 8n } };
  const roles = { fetch: vi.fn(async (id?: string) => id ? role : undefined) };
  const guild = { id: guildId, ownerId, members, bans, roles } as unknown as Guild;
  return { guild, members, bans, roles, house, requester, target, role };
}

describe("Discord moderation", () => {
  it("parses only an explicit single-target command with a reason", () => {
    expect(explicitModerationCommand(`ban <@${userId}> Spam`, guildId)).toEqual(input);
    expect(explicitModerationCommand(`unban ${userId} Appeal accepted`, guildId)).toMatchObject({ action: "unban", userId });
    expect(explicitModerationCommand(`could you ban ${userId} Spam`, guildId)).toBeUndefined();
    expect(explicitModerationCommand(`ban ${userId}`, guildId)).toBeUndefined();
  });
  it("checks fresh permission and hierarchy, uses the requester in the reason, and preserves messages", async () => {
    const f = fakeGuild();
    expect(await moderateGuildMember(f.guild, input, requesterId)).toEqual({ status: "banned", guildId, userId });
    expect(f.roles.fetch).toHaveBeenCalledOnce();
    expect(f.members.fetchMe).toHaveBeenCalledWith({ force: true });
    expect(f.house.permissions.has).toHaveBeenCalledWith(PermissionFlagsBits.BanMembers);
    expect(f.requester.permissions.has).toHaveBeenCalledWith(PermissionFlagsBits.BanMembers);
    expect(f.members.ban).toHaveBeenCalledExactlyOnceWith(userId, { reason: `Discord Waifus / Norma (requested by ${requesterId}): Spam`, deleteMessageSeconds: 0 });
  });
  it.each([{ houseAllowed: false }, { requesterAllowed: false }, { hierarchy: 0 }, { bannable: false }])("refuses missing authority %j", async (options) => {
    const f = fakeGuild(options);
    await expect(moderateGuildMember(f.guild, input, requesterId)).rejects.toThrow();
    expect(f.members.ban).not.toHaveBeenCalled();
  });
  it.each([ownerId, requesterId, houseId])("protects privileged/self targets %s", async (target) => {
    const f = fakeGuild();
    await expect(moderateGuildMember(f.guild, { ...input, userId: target }, requesterId)).rejects.toThrow();
    expect(f.members.ban).not.toHaveBeenCalled();
  });
  it("unbans only with permission and an existing ban", async () => {
    const f = fakeGuild();
    expect(await moderateGuildMember(f.guild, { ...input, action: "unban" }, requesterId)).toMatchObject({ status: "unbanned" });
    expect(f.bans.fetch).toHaveBeenCalledWith({ user: userId, force: true });
    expect(f.bans.remove).toHaveBeenCalledExactlyOnceWith(userId, expect.stringContaining(requesterId));
    const denied = fakeGuild({ requesterAllowed: false });
    await expect(moderateGuildMember(denied.guild, { ...input, action: "unban" }, requesterId)).rejects.toThrow();
    expect(denied.bans.remove).not.toHaveBeenCalled();
  });
});


describe("extended native moderation", () => {
  it("binds timeout duration, role and channel arguments to the human command", () => {
    const timeout = explicitModerationCommand(`timeout <@${userId}> 60 Spam`, guildId)!;
    expect(timeout).toMatchObject({ action: "timeout", userId, seconds: 60 });
    expect(sameModerationTarget(timeout, ModerationInputSchema.parse({ ...timeout, reason: "model rewrite", seconds: 60 }))).toBe(true);
    expect(sameModerationTarget(timeout, ModerationInputSchema.parse({ ...timeout, seconds: 3600 }))).toBe(false);
    expect(explicitModerationCommand(`timeout ${userId} 2419201 Spam`, guildId)).toBeUndefined();
    expect(explicitModerationCommand(`add-role ${userId} <@&100000000000000006> Reason`, guildId)).toMatchObject({ action: "add_role", userId, roleId: "100000000000000006" });
    expect(explicitModerationCommand(`set-nickname ${userId} "New Name" Reason`, guildId)).toMatchObject({ action: "set_nickname", nickname: "New Name" });
    expect(explicitModerationCommand(`delete-message <#100000000000000007> 100000000000000008 Spam`, guildId)).toMatchObject({ action: "delete_message", channelId: "100000000000000007", messageId: "100000000000000008" });
    expect(explicitModerationCommand(`delete-messages 100000000000000007 100000000000000008 Spam`, guildId)).toBeUndefined();
  });
  it("uses Kick Members and Moderate Members separately, and clears a timeout with null", async () => {
    const f = fakeGuild();
    expect(await moderateGuildMember(f.guild, { ...input, action: "kick" }, requesterId)).toMatchObject({ status: "kicked" });
    expect(f.house.permissions.has).toHaveBeenCalledWith(PermissionFlagsBits.KickMembers);
    await moderateGuildMember(f.guild, { ...input, action: "timeout", seconds: 60 }, requesterId);
    expect(f.target.timeout).toHaveBeenCalledWith(60000, expect.any(String));
    expect(f.requester.permissions.has).toHaveBeenCalledWith(PermissionFlagsBits.ModerateMembers);
    await moderateGuildMember(f.guild, { ...input, action: "clear_timeout" }, requesterId);
    expect(f.target.timeout).toHaveBeenLastCalledWith(null, expect.any(String));
    const deny = fakeGuild({ bannable: false });
    await expect(moderateGuildMember(deny.guild, { ...input, action: "timeout", seconds: 60 }, requesterId)).rejects.toThrow();
    expect(deny.target.timeout).not.toHaveBeenCalled();
  });
  it("assigns and removes existing manageable roles and refuses privilege escalation", async () => {
    const f = fakeGuild();
    const roleId = f.role.id;
    await moderateGuildMember(f.guild, { ...input, action: "add_role", roleId }, requesterId);
    expect(f.target.roles.add).toHaveBeenCalledWith(f.role, expect.any(String));
    await moderateGuildMember(f.guild, { ...input, action: "remove_role", roleId }, requesterId);
    expect(f.target.roles.remove).toHaveBeenCalledWith(f.role, expect.any(String));
    const denied = fakeGuild();
    denied.requester.permissions.has.mockImplementation((permission) => permission !== denied.role.permissions);
    await expect(moderateGuildMember(denied.guild, { ...input, action: "add_role", roleId }, requesterId)).rejects.toThrow(/permissions you do not have/);
    expect(denied.target.roles.add).not.toHaveBeenCalled();
    const uneditable = fakeGuild(); uneditable.role.editable = false;
    await expect(moderateGuildMember(uneditable.guild, { ...input, action: "add_role", roleId }, requesterId)).rejects.toThrow();
    expect(uneditable.target.roles.add).not.toHaveBeenCalled();
  });
  it("sets and clears nicknames only on manageable target members", async () => {
    const f = fakeGuild();
    await moderateGuildMember(f.guild, { ...input, action: "set_nickname", nickname: "New Name" }, requesterId);
    expect(f.target.setNickname).toHaveBeenCalledWith("New Name", expect.any(String));
    await moderateGuildMember(f.guild, { ...input, action: "clear_nickname" }, requesterId);
    expect(f.target.setNickname).toHaveBeenLastCalledWith(null, expect.any(String));
  });
  it("scopes message deletion, slowmode and read permissions to the exact channel; refuses bulk from Discord", async () => {
    const f = fakeGuild();
    const channelId = "100000000000000007", messageId = "100000000000000008", messageId2 = "100000000000000009";
    const deleted = vi.fn(async () => undefined);
    const one = { id: messageId, createdTimestamp: Date.now(), delete: deleted, author: { id: userId }, content: "text", createdAt: new Date() };
    const messageFetch = vi.fn(async (args) => args.message ? { ...one, id: args.message } : new Collection([[messageId, one]]));
    const permitted = vi.fn(() => true);
    const ch = { id: channelId, guild: f.guild, type: ChannelType.GuildText, permissionsFor: () => ({ has: permitted }),
      isTextBased: () => true, isThread: () => false, messages: { fetch: messageFetch }, bulkDelete: vi.fn(async (ids: string[]) => new Collection(ids.map((id) => [id, one]))), setRateLimitPerUser: vi.fn(async () => undefined) };
    Object.assign(f.guild, { channels: { fetch: vi.fn(async () => ch) } });
    const base = { guildId, channelId, reason: "Spam" };
    await moderateGuildMember(f.guild, { ...base, action: "delete_message", messageId }, requesterId);
    expect(deleted).toHaveBeenCalledOnce();
    expect(permitted).toHaveBeenCalledWith([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory, PermissionFlagsBits.ManageMessages]);
    await expect(moderateGuildMember(f.guild, { ...base, action: "delete_messages", messageIds: [messageId, messageId2] }, requesterId)).rejects.toThrow(/dashboard/);
    expect(ch.bulkDelete).not.toHaveBeenCalled();
    expect(await moderateGuildMember(f.guild, { ...base, action: "delete_messages", messageIds: [messageId, messageId2] })).toMatchObject({ deletedCount: 2 });
    await moderateGuildMember(f.guild, { ...base, action: "slowmode", seconds: 5 }, requesterId);
    expect(ch.setRateLimitPerUser).toHaveBeenCalledWith(5, expect.any(String));
    const lookup = await readGuildModeration(f.guild, { guildId, channelId, action: "list_messages", limit: 1 }, requesterId);
    expect(lookup).toMatchObject({ data: [{ messageId, userId, content: "text" }] });
    permitted.mockReturnValue(false);
    await expect(readGuildModeration(f.guild, { guildId, channelId, action: "list_messages", limit: 1 }, requesterId)).rejects.toThrow();
    await expect(moderateGuildMember(f.guild, { ...base, action: "delete_message", messageId }, requesterId)).rejects.toThrow();
    expect(deleted).toHaveBeenCalledOnce();
  });
  it("changes only the everyone send bit and never explicitly grants access on unlock", async () => {
    const f = fakeGuild();
    const channelId = "100000000000000007";
    const everyone = { id: guildId };
    Object.assign(f.roles, { everyone });
    const edit = vi.fn(async () => undefined);
    const deny = { has: vi.fn(() => true) };
    const ch = { id: channelId, guild: f.guild, type: ChannelType.GuildText, permissionsFor: () => ({ has: () => true }), isThread: () => false, isTextBased: () => true,
      permissionOverwrites: { cache: new Collection([[guildId, { deny }]]), edit } };
    Object.assign(f.guild, { channels: { fetch: vi.fn(async () => ch) } });
    const base = { guildId, channelId, reason: "Slow escalation" };
    await moderateGuildMember(f.guild, { ...base, action: "lock_channel" }, requesterId);
    expect(edit).toHaveBeenLastCalledWith(everyone, { SendMessages: false }, { reason: expect.any(String) });
    await moderateGuildMember(f.guild, { ...base, action: "unlock_channel" }, requesterId);
    expect(edit).toHaveBeenLastCalledWith(everyone, { SendMessages: null }, { reason: expect.any(String) });
    deny.has.mockReturnValue(false);
    await expect(moderateGuildMember(f.guild, { ...base, action: "unlock_channel" }, requesterId)).rejects.toThrow();
    expect(edit).toHaveBeenCalledTimes(2);
  });
  it("locks and archives threads independently and protects private thread reads", async () => {
    const f = fakeGuild();
    const channelId = "100000000000000007";
    const has = vi.fn(() => true);
    const ch = { id: channelId, guild: f.guild, type: ChannelType.PublicThread, permissionsFor: () => ({ has }), isThread: () => true, isTextBased: () => true,
      setArchived: vi.fn(async () => undefined), setLocked: vi.fn(async () => undefined), messages: { fetch: vi.fn() } };
    Object.assign(f.guild, { channels: { fetch: vi.fn(async () => ch) } });
    const base = { guildId, channelId, reason: "Resolved" };
    await moderateGuildMember(f.guild, { ...base, action: "lock_thread" }, requesterId);
    expect(ch.setLocked).toHaveBeenLastCalledWith(true, expect.any(String));
    expect(ch.setArchived).not.toHaveBeenCalled();
    await moderateGuildMember(f.guild, { ...base, action: "archive_thread" }, requesterId);
    expect(ch.setArchived).toHaveBeenLastCalledWith(true, expect.any(String));
    await moderateGuildMember(f.guild, { ...base, action: "unarchive_thread" }, requesterId);
    expect(ch.setArchived).toHaveBeenLastCalledWith(false, expect.any(String));
    Object.assign(ch, { type: ChannelType.PrivateThread });
    has.mockImplementation((p) => p !== PermissionFlagsBits.ManageThreads);
    await expect(readGuildModeration(f.guild, { guildId, channelId, action: "list_messages", limit: 5 }, requesterId)).rejects.toThrow(/private thread/);
    expect(ch.messages.fetch).not.toHaveBeenCalled();
  });
  it("rejects invalid durations and duplicate bulk IDs before an operation", () => {
    const channelId = "100000000000000007";
    expect(ModerationInputSchema.safeParse({ guildId, channelId, action: "slowmode", seconds: 21601, reason: "x" }).success).toBe(false);
    expect(ModerationInputSchema.safeParse({ guildId, channelId, action: "delete_messages", messageIds: [userId, userId], reason: "x" }).success).toBe(false);
  });
});
