import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import {
  ActionRowBuilder, ActivityType, ApplicationIntegrationType, ButtonBuilder, ButtonStyle, Client, EmbedBuilder, Events,
  GatewayIntentBits, InteractionContextType, MessageFlags, OAuth2Scopes, PermissionFlagsBits, Routes,
  UserSelectMenuBuilder,
} from 'discord.js';
import { activeRound, canUseRound, inviteBlocked, scopeFor } from './game-state.js';
import { canAnswerMarriage, changeFamily, changeMarriage, familyFor, hasChild, hasSibling, marriageFor, marriagesFor } from './family-state.js';

function minutes(name, fallback) {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isFinite(value) || value <= 0 || value > 525600) {
    throw new Error(name + ' must be a positive number of minutes up to 525600.');
  }
  return Math.ceil(value * 60000);
}

const revealDelay = minutes('REVEAL_MINUTES', 240);
const birthDelay = minutes('BIRTH_MINUTES', 1440);
const inviteDelay = 10 * 60000;
const heartGif = 'https://media.giphy.com/media/v1.Y2lkPTc5MGI3NjExZTAxZW54NXZscGNqYTcyYnk2MzUweG5lanVmNGwwbzE2ODhxdzR1MSZlcD12MV9naWZzX3NlYXJjaCZjdD1n/mXE1uuXb8umXspIZCO/giphy.gif';
const { DISCORD_TOKEN: token, DISCORD_SERVER_ID: serverId } = process.env;
if (!token || (serverId && !/^\d{17,20}$/.test(serverId))) {
  throw new Error('Set DISCORD_TOKEN in .env. DISCORD_SERVER_ID, if present, must be a valid server ID.');
}

const file = new URL('./rounds.json', import.meta.url);
const temp = new URL('./rounds.json.tmp', import.meta.url);
const familyFile = new URL('./families.json', import.meta.url);
const familyTemp = new URL('./families.json.tmp', import.meta.url);
let rounds = {};
let families = { relationships: {}, invites: {} };
try {
  rounds = JSON.parse(readFileSync(file, 'utf8'));
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}
try {
  families = JSON.parse(readFileSync(familyFile, 'utf8'));
  families.relationships ??= {};
  families.invites ??= {};
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}

function saveFamilies(updated) {
  writeFileSync(familyTemp, JSON.stringify(updated, null, 2), { mode: 0o600 });
  renameSync(familyTemp, familyFile);
  families = updated;
}

function save(id, record) {
  const updated = { ...rounds };
  if (record) updated[id] = record;
  else delete updated[id];
  writeFileSync(temp, JSON.stringify(updated, null, 2), { mode: 0o600 });
  renameSync(temp, file);
  rounds = updated;
}

// Existing single-server rounds predate the guild field. Keep them in their original server.
if (serverId) {
  for (const [id, round] of Object.entries(rounds)) {
    if (!round.guild) save(id, { ...round, guild: serverId });
  }
}

const client = new Client({ intents: [GatewayIntentBits.Guilds] });
const mention = id => '<@' + id + '>';
const relative = ms => '<t:' + Math.ceil(ms / 1000) + ':R>';
const silent = { parse: [], repliedUser: false };
const ping = id => ({ ...silent, users: [id] });
const privateReply = (interaction, content) =>
  interaction.reply({ content, flags: MessageFlags.Ephemeral, allowedMentions: silent });
const babyNames = ['Sir Wiggles', 'Crumb', 'Pickle Junior', 'Duchess Naps', 'Bean Supreme', 'Captain Drool'];
const ultrasoundFindings = [
  'The baby appears to be practicing karate.',
  'The baby is demanding a tiny crown.',
  'The baby is already judging everyone’s music taste.',
  'The baby is holding a very small spoon.',
  'The baby has requested a room with better Wi-Fi.',
];
const gifts = {
  crown: 'Tiny Crown',
  pickles: 'Emergency Pickles',
  diapers: 'Diamond Diapers',
};
const babyPets = [
  'a duckling in tiny boots',
  'a dragon that sneezes confetti',
  'a hamster with a briefcase',
  'a sleepy capybara',
  'a goose with an attitude',
];
const kickMessages = [
  '👶 The baby kicked the Wi-Fi router.',
  '👶 The baby is practicing karate in there.',
  '👶 The baby kicked exactly when someone said “bedtime.”',
  '👶 The baby just shat themselves.',
  '👶 The baby is bored hmph.',
  '👶 The baby tells you to behave.',
  '👶 The baby wants to watch some cartoons.',
];
const randomItem = items => items[Math.floor(Math.random() * items.length)];

async function saveAndReply(id, previous, updated, interaction, response) {
  save(id, updated);
  try {
    return await interaction.reply(response);
  } catch (error) {
    if (rounds[id] === updated) save(id, previous);
    throw error;
  }
}

function closestGuess(round) {
  const guesses = Object.entries(round.guesses ?? {});
  guesses.sort(([, a], [, b]) =>
    Math.abs(a.grams - round.birthWeight) - Math.abs(b.grams - round.birthWeight) || a.at - b.at);
  if (!guesses.length) return 'Nobody guessed the birth weight.';
  const [userId, guess] = guesses[0];
  return 'Closest guess: ' + mention(userId) + ' with ' + guess.grams + ' g.';
}

async function command(interaction) {
  const name = interaction.commandName;
  if (name === 'impregnant') return invite(interaction);
  if (name === 'adopt' || name === 'abort' || name === 'family') return familyCommand(interaction);
  if (['marry', 'divorce', 'anniversary', 'familytree'].includes(name)) return marriageCommand(interaction);
  const target = name === 'guessbirth' ? (interaction.options.getUser('member')?.id ?? interaction.user.id) : interaction.user.id;
  const entry = activeRound(rounds, scopeFor(interaction), target);
  if (!entry) return privateReply(interaction, 'That member has no active pregnancy game.');
  const [id, round] = entry;

  if (name === 'remind') {
    if (round.context === InteractionContextType.PrivateChannel &&
        interaction.context === InteractionContextType.PrivateChannel) {
      if (round.stage === 'child' && Date.now() >= round.due) {
        const reopened = { ...round, stage: 'birth', child: null, reminded: true };
        save(id, reopened);
        return interaction.reply({ ...card(id, reopened), allowedMentions: silent });
      }
      if (round.stage === 'party' ||
          (round.stage === 'birth' || round.stage === 'reveal') && Date.now() >= round.due) {
        return interaction.reply({ ...card(id, round), allowedMentions: silent });
      }
    }
    const timing = round.stage === 'reveal'
      ? '⏰ **The countdown is on!** Gender reveal ' + relative(round.due) + '. Estimated birth ' + relative(round.due + birthDelay) + ' if you reveal on time.'
      : round.stage === 'party' ? '🎊 Choose the gender to start the 24-hour birth timer.'
      : round.stage === 'birth' ? '🍼 Your baby is due ' + relative(round.due) + '.'
      : '👶 The baby has arrived. The kid invitation expires ' + relative(round.due) + '.';
    return privateReply(interaction, timing);
  }
  if (name === 'ultrasound') {
    return interaction.reply({ content: '🩻 **' + mention(round.parent) + '’s ultrasound report:** ' + randomItem(ultrasoundFindings), allowedMentions: silent });
  }
  if (name === 'babyname') {
    const chosen = interaction.options.getString('name');
    if (chosen) {
      save(id, { ...round, name: chosen });
      return interaction.reply({ content: '🍼 **Baby nickname chosen:** ' + chosen + '!', allowedMentions: silent });
    }
    const pool = [...babyNames];
    const suggestions = Array.from({ length: 3 }, () => pool.splice(Math.floor(Math.random() * pool.length), 1)[0]);
    return interaction.reply({
      content: '🍼 **Baby name ideas:** ' + suggestions.join(', ') + '. Use `/babyname name:` to pick your own nickname.' +
        (round.name ? ' Current nickname: ' + round.name + '.' : ''), allowedMentions: silent,
    });
  }
  if (name === 'babyshower') {
    if (round.shower) return privateReply(interaction, 'Your baby shower is already open.');
    save(id, { ...round, shower: true });
    return interaction.reply({
      content: '🎁 **' + mention(round.parent) + '’s baby shower is open!** Bring a tiny, completely unnecessary gift. Gifts so far: **0**.',
      components: [buttons(id, Object.entries(gifts).map(([key, label]) => ['gift_' + key, label, ButtonStyle.Primary]))],
      allowedMentions: silent,
    });
  }
  if (name === 'guessbirth') {
    if (round.stage !== 'birth' || Date.now() >= round.due) {
      return privateReply(interaction, 'Birth-weight guesses open after the gender choice and close when the baby arrives.');
    }
    const grams = interaction.options.getInteger('grams', true);
    save(id, { ...round, guesses: { ...round.guesses, [interaction.user.id]: { grams, at: Date.now() } } });
    return privateReply(interaction, '⚖️ Your guess of **' + grams + ' g** is saved. You can change it before the timer ends.');
  }
  if (name === 'godparent') {
    if (round.context === InteractionContextType.BotDM) {
      return privateReply(interaction, 'Invite a godparent from a server or a chat with friends.');
    }
    const member = interaction.options.getUser('member', true);
    if (member.bot || member.id === round.parent || member.id === round.child) {
      return privateReply(interaction, 'Pick another person in this chat.');
    }
    if (round.godparent) return privateReply(interaction, mention(round.godparent) + ' is already this baby’s godparent.');
    if (round.godparentInvite?.expiresAt > Date.now()) {
      return privateReply(interaction, 'A godparent invitation is already waiting for a reply.');
    }
    const invitation = { user: member.id, token: randomUUID().slice(0, 8), expiresAt: Date.now() + inviteDelay };
    return saveAndReply(id, round, { ...round, godparentInvite: invitation }, interaction, {
      content: '💌 ' + mention(member.id) + ', ' + mention(round.parent) + ' invites you to be the baby’s godparent! Reply ' +
        relative(invitation.expiresAt) + '.',
      components: [buttons(id, [
        ['godparent_yes_' + invitation.token, 'Accept 💖', ButtonStyle.Success],
        ['godparent_no_' + invitation.token, 'Decline', ButtonStyle.Secondary],
      ])],
      allowedMentions: ping(member.id),
    });
  }
  if (name === 'babypet') {
    if (round.pet) return privateReply(interaction, 'Your baby already has ' + round.pet + '.');
    const pet = randomItem(babyPets);
    return saveAndReply(id, round, { ...round, pet }, interaction,
      { content: '🐾 ' + mention(round.parent) + '’s baby adopted ' + pet + '!', allowedMentions: silent });
  }
  if (name === 'kick') {
    const now = Date.now();
    if (round.stage === 'child' || (round.stage === 'birth' && now >= round.due)) {
      return privateReply(interaction, 'The baby has already arrived.');
    }
    if (now - (round.lastKickAt ?? 0) < inviteDelay) {
      return privateReply(interaction, 'The baby is resting. Try another kick ' + relative(round.lastKickAt + inviteDelay) + '.');
    }
    return saveAndReply(id, round, { ...round, lastKickAt: now }, interaction,
      { content: randomItem(kickMessages), allowedMentions: silent });
  }
  if (name === 'panic') {
    if (round.context === InteractionContextType.BotDM) {
      return privateReply(interaction, 'The baby-sock panic needs friends in a server or shared chat.');
    }
    if (round.stage === 'child' || (round.stage === 'birth' && Date.now() >= round.due)) {
      return privateReply(interaction, 'The baby has already arrived.');
    }
    if (round.panic?.endsAt > Date.now()) return privateReply(interaction, 'There is already a panic in progress.');
    const panic = { token: randomUUID().slice(0, 8), endsAt: Date.now() + 60000, helpers: [] };
    return saveAndReply(id, round, { ...round, panic }, interaction, {
      content: '🚨 ' + mention(round.parent) + ' is panicking over a missing baby sock! Two people must press **Stay calm** ' +
        'before ' + relative(panic.endsAt) + '. Helpers: 0/2.',
      components: [buttons(id, [['calm_' + panic.token, 'Stay calm', ButtonStyle.Primary]])],
      allowedMentions: silent,
    });
  }
}

function familyButtons(id, confirm, cancel) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('family:' + id + ':yes').setLabel(confirm).setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId('family:' + id + ':no').setLabel(cancel).setStyle(ButtonStyle.Secondary),
  );
}

async function familyCommand(interaction) {
  const scope = scopeFor(interaction);
  const owner = interaction.user.id;
  const name = interaction.commandName;
  if (name === 'family') {
    const family = familyFor(families, scope);
    const children = family.children[owner] ?? [];
    const siblings = family.siblings[owner] ?? [];
    return privateReply(interaction, '🏡 **Your family**\nAdopted kids (' + children.length + '): ' +
      (children.length ? children.map(mention).join(', ') : 'none yet') + '\nSiblings: ' +
      (siblings.length ? siblings.map(mention).join(', ') : 'none yet'));
  }
  const sibling = interaction.options.getUser('sibling');
  const user = interaction.options.getUser('user');
  if (sibling && user) return privateReply(interaction, 'Choose either `user` or `sibling`, not both.');
  const other = sibling ?? user;
  if (other && (other.bot || other.id === owner)) return privateReply(interaction, 'Choose another person in this chat.');
  if (other && interaction.context === InteractionContextType.BotDM) {
    return privateReply(interaction, 'Invite someone from a server or a chat with friends.');
  }
  if (name === 'adopt' && !other) return privateReply(interaction, 'Choose a person to adopt or invite as a sibling.');

  let kind, recipient, content, confirm, cancel;
  if (name === 'adopt') {
    kind = sibling ? 'adopt_sibling' : 'adopt_child';
    if (sibling ? hasSibling(families, scope, owner, other.id) : hasChild(families, scope, owner, other.id)) {
      return privateReply(interaction, '🏡 You’re already family!');
    }
    recipient = other.id;
    content = sibling
      ? '💞 **A sibling invitation!** ' + mention(owner) + ' wants ' + mention(recipient) + ' to be their sibling. Do you accept?'
      : '🏡 **An adoption invitation!** ' + mention(owner) + ' would like to adopt ' + mention(recipient) +
        '. Do you want to join their family?';
    confirm = sibling ? 'Accept sibling 💖' : 'Accept adoption 💖';
    cancel = 'Decline';
  } else if (sibling || (user && hasChild(families, scope, owner, user.id))) {
    kind = sibling ? 'abort_sibling' : 'abort_child';
    if (sibling && !hasSibling(families, scope, owner, sibling.id)) {
      return privateReply(interaction, 'You and ' + mention(sibling.id) + ' aren’t siblings here.');
    }
    recipient = owner;
    content = sibling ? '🕊️ Remove your sibling bond with ' + mention(sibling.id) + '?'
      : '🕊️ Remove ' + mention(user.id) + ' from your adopted kids?';
    confirm = 'Confirm removal'; cancel = 'Keep family';
  } else {
    const target = user?.id ?? owner;
    const entry = activeRound(rounds, scope, target);
    if (!entry) return privateReply(interaction, 'That person has no active pregnancy game here.');
    kind = user ? 'abort_pregnancy' : 'abort_self';
    recipient = target;
    content = user
      ? '🕊️ ' + mention(owner) + ' asked ' + mention(target) + ' to end their current pregnancy game. ' +
        mention(target) + ', only you can confirm this.'
      : '🕊️ End your current pregnancy game? This will cancel its reveal and birth timers.';
    confirm = 'Confirm'; cancel = 'Keep playing';
  }

  const id = randomUUID();
  const expiresAt = Date.now() + inviteDelay;
  const request = { kind, scope, owner, other: other?.id, recipient, expiresAt, channel: interaction.channelId };
  saveFamilies({ ...families, invites: { ...families.invites, [id]: request } });
  try {
    await interaction.reply({
      content: content + (name === 'adopt' ? '\nReply ' + relative(expiresAt) + '.' : ''),
      components: [familyButtons(id, confirm, cancel)],
      ...(recipient === owner ? { flags: MessageFlags.Ephemeral } : {}),
      allowedMentions: recipient === owner ? silent : ping(recipient),
    });
  } catch (error) {
    const invites = { ...families.invites };
    delete invites[id];
    saveFamilies({ ...families, invites });
    throw error;
  }
}

async function familyResponse(interaction) {
  const [, id, action] = interaction.customId.split(':');
  const request = families.invites[id];
  if (!request) return privateReply(interaction, 'This invitation has already ended.');
  if (request.scope !== scopeFor(interaction) || request.channel !== interaction.channelId) {
    return privateReply(interaction, 'This invitation belongs to another chat.');
  }
  if (request.recipient !== interaction.user.id) {
    return privateReply(interaction, 'This choice is for ' + mention(request.recipient) + '.');
  }
  const invites = { ...families.invites };
  delete invites[id];
  saveFamilies({ ...families, invites });
  const { kind, owner, other, scope } = request;
  if (Date.now() >= request.expiresAt) {
    return interaction.update({ content: '⏰ This invitation expired. Ask again in a bit.', components: [], allowedMentions: silent });
  }
  if (action === 'no') {
    const text = kind.startsWith('adopt') ? '💌 ' + mention(interaction.user.id) + ' declined the family invitation.'
      : '💖 Your game or family is still going.';
    return interaction.update({ content: text, components: [], allowedMentions: silent });
  }
  if (action !== 'yes') return privateReply(interaction, 'That option is unavailable.');
  let result;
  if (kind === 'adopt_child' || kind === 'adopt_sibling') {
    const sibling = kind === 'adopt_sibling';
    const already = sibling ? hasSibling(families, scope, owner, other) : hasChild(families, scope, owner, other);
    if (already) result = '🏡 You’re already family!';
    else {
      saveFamilies(changeFamily(families, scope, sibling ? 'sibling' : 'child', owner, other, true));
      result = sibling ? '💞 ' + mention(owner) + ' and ' + mention(other) + ' are siblings now!'
        : '🏡 ' + mention(other) + ' joined ' + mention(owner) + '’s family! Adopted kids: **' +
          (familyFor(families, scope).children[owner]?.length ?? 0) + '**.';
    }
  } else if (kind === 'abort_child' || kind === 'abort_sibling') {
    const sibling = kind === 'abort_sibling';
    const exists = sibling ? hasSibling(families, scope, owner, other) : hasChild(families, scope, owner, other);
    if (!exists) result = 'That family bond has already ended.';
    else {
      saveFamilies(changeFamily(families, scope, sibling ? 'sibling' : 'child', owner, other, false));
      result = sibling ? '🕊️ The sibling bond with ' + mention(other) + ' has ended.'
        : '🕊️ ' + mention(other) + ' was removed from your adopted kids.';
    }
  } else {
    const target = kind === 'abort_self' ? owner : other;
    const entry = activeRound(rounds, scope, target);
    if (entry) {
      save(entry[0]);
      result = '🕊️ ' + mention(target) + ' ended this pregnancy game.';
    } else result = 'That pregnancy game has already ended.';
  }
  return interaction.update({ content: result, components: [], allowedMentions: silent });
}

const weddingColors = { couple: 0xf2a7c6, platonic: 0xb8a3e8 };
function weddingCard(kind, starter, partner) {
  const romantic = kind === 'couple';
  const embed = new EmbedBuilder()
    .setColor(weddingColors[kind])
    .setTitle(romantic ? '💍 WILL YOU MARRY ME?' : '🪻 A PLATONIC PROPOSAL')
    .setDescription(romantic
      ? mention(starter) + ' has a very important question for ' + mention(partner) + '…\n\n**Will you marry them?** 💖'
      : mention(starter) + ' asked ' + mention(partner) + ' to be their platonic spouse!\n\n' +
        '**No romance—just loyalty, shared snacks, and matching levels of chaos.**')
    .setFooter({ text: 'Pregnant Bot • answer within 10 minutes' });
  if (romantic) embed.setImage(heartGif);
  return embed;
}

function marriageButtons(id, kind) {
  const confirm = kind === 'divorce' ? 'End marriage' : kind === 'couple' ? 'YES, I DO 💖' : 'PLATONICALLY, I DO 🤝';
  const decline = kind === 'divorce' ? 'Keep married' : kind === 'couple' ? 'No, sorry 🕊️' : 'No thank you 🫶';
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('marriage:' + id + ':yes')
      .setLabel(confirm).setStyle(kind === 'divorce' ? ButtonStyle.Danger : ButtonStyle.Success),
    new ButtonBuilder().setCustomId('marriage:' + id + ':no')
      .setLabel(decline).setStyle(ButtonStyle.Secondary),
  );
}

function marriageResult(type, owner, other, status, at = Date.now()) {
  const romantic = type === 'couple';
  const titles = {
    yes: romantic ? '💍 THE WEDDING BELLS ARE LOUD' : '🤝 PLATONICALLY MARRIED',
    no: '💌 PROPOSAL DECLINED',
    expired: '⏰ THE PROPOSAL EXPIRED',
    ended: '🕊️ A NEW CHAPTER',
  };
  const descriptions = {
    yes: romantic ? mention(owner) + ' and ' + mention(other) + ' are officially married!\n' +
      'Someone get the tiny cake. This is family history now. ✨'
      : mention(owner) + ' and ' + mention(other) + ' are officially platonic spouses!\n' +
        'Besties with wedding privileges. Someone throw flowers. 🪻',
    no: mention(other) + ' said no to ' + mention(owner) + '’s proposal. The flowers are being taken home.',
    expired: mention(other) + ' didn’t answer ' + mention(owner) + '’s proposal in time. Try again later.',
    ended: mention(owner) + ' and ' + mention(other) + ' have gone their separate ways. The tiny cake can stay.',
  };
  const embed = new EmbedBuilder().setColor(weddingColors[type]).setTitle(titles[status])
    .setDescription(descriptions[status]);
  if (status === 'yes') embed.setFooter({ text: 'Officially married' }).setTimestamp(at);
  return embed;
}

function shortList(ids) {
  const unique = [...new Set(ids)];
  if (!unique.length) return 'Nobody yet';
  // Keep the card readable even when someone has adopted a large family.
  return unique.slice(0, 35).map(mention).join(', ') +
    (unique.length > 35 ? '\n…and ' + (unique.length - 35) + ' more.' : '');
}

async function marriageCommand(interaction) {
  const owner = interaction.user.id;
  const name = interaction.commandName;
  if (name === 'familytree') {
    const person = interaction.options.getUser('member') ?? interaction.user;
    const family = familyFor(families, scopeFor(interaction));
    const parents = Object.entries(family.children).filter(([, children]) => children.includes(person.id))
      .map(([parent]) => parent);
    const marriages = marriagesFor(families, person.id);
    const embed = new EmbedBuilder().setColor(0x8bcfa7).setTitle('🌳 ' + person.displayName + '’s family tree')
      .setThumbnail(person.displayAvatarURL())
      .setDescription('A little look at ' + mention(person.id) + '’s family in this chat. 🌿')
      .addFields(
        { name: '💍 Romantic partners', value: shortList(marriages.filter(entry => entry.type === 'couple').map(entry => entry.partner)) },
        { name: '🪻 Platonic partners', value: shortList(marriages.filter(entry => entry.type === 'platonic').map(entry => entry.partner)) },
        { name: '🌱 Parents', value: shortList(parents), inline: true },
        { name: '🫶 Siblings', value: shortList(family.siblings[person.id] ?? []), inline: true },
        { name: '👶 Adopted kids', value: shortList(family.children[person.id] ?? []) },
      )
      .setFooter({ text: 'Pregnant Bot • family tree' });
    return interaction.reply({ embeds: [embed], allowedMentions: silent });
  }
  const marriages = marriagesFor(families, owner);
  const member = interaction.options.getUser('member');
  const rawId = interaction.options.getString('user_id');
  if (member && rawId) return privateReply(interaction, 'Choose either `member` or `user_id`.');
  const targetId = member?.id ?? rawId?.trim().replace(/^<@!?(\d{17,20})>$/, '$1');
  if (rawId && !/^\d{17,20}$/.test(targetId)) return privateReply(interaction, 'Paste a valid Discord user ID.');
  const selected = targetId ? marriageFor(families, owner, targetId) : null;
  if (name === 'anniversary') {
    if (!marriages.length) return privateReply(interaction, '💌 You haven’t married anyone yet.');
    if (targetId && !selected) return privateReply(interaction, '💌 You aren’t married to that person.');
    const entries = selected ? [selected] : marriages;
    const lines = entries.slice(0, 25).map(entry => {
      const days = Math.floor((Date.now() - entry.at) / 86400000);
      return (entry.type === 'couple' ? '💍 ' : '🪻 ') + mention(entry.partner) + ' • **' + days +
        ' ' + (days === 1 ? 'day' : 'days') + '**\nSince <t:' + Math.floor(entry.at / 1000) + ':D> ✨';
    });
    const embed = new EmbedBuilder().setColor(weddingColors[selected?.type ?? 'couple'])
      .setTitle('💞 YOUR ANNIVERSARIES')
      .setDescription(lines.join('\n\n') + (entries.length > 25 ? '\n\n…and ' + (entries.length - 25) +
        ' more. Choose a partner to see their anniversary.' : ''));
    return interaction.reply({ embeds: [embed], allowedMentions: silent });
  }
  if (name === 'divorce') {
    if (!marriages.length) return privateReply(interaction, '💌 You aren’t married right now.');
    if (targetId && !selected) return privateReply(interaction, '💌 You aren’t married to that person.');
    if (!targetId && marriages.length > 1) return privateReply(interaction,
      '🕊️ Choose which partner to divorce with `/divorce member:` or `/divorce user_id:`.\nYour partners: ' +
      shortList(marriages.map(entry => entry.partner)));
    const marriage = selected ?? marriages[0];
    const id = randomUUID();
    const request = { kind: 'divorce', owner, other: marriage.partner, recipient: owner, marriageAt: marriage.at,
      channel: interaction.channelId, scope: scopeFor(interaction), expiresAt: Date.now() + inviteDelay };
    saveFamilies({ ...families, invites: { ...families.invites, [id]: request } });
    try {
      return await interaction.reply({
        content: '🕊️ End your ' + (marriage.type === 'platonic' ? 'platonic ' : '') + 'marriage with ' +
          mention(marriage.partner) + '?',
        components: [marriageButtons(id, 'divorce')], flags: MessageFlags.Ephemeral, allowedMentions: silent,
      });
    } catch (error) {
      const invites = { ...families.invites }; delete invites[id]; saveFamilies({ ...families, invites });
      throw error;
    }
  }

  const kind = interaction.options.getSubcommand(true);
  if (member && rawId || !member && !rawId) {
    return privateReply(interaction, 'Choose one person with `member` or `user_id`.');
  }
  let other = member;
  if (rawId) {
    other = await client.users.fetch(targetId).catch(() => null);
    if (!other) return privateReply(interaction, 'I couldn’t find that user.');
  }
  if (other.bot || other.id === owner) return privateReply(interaction, 'Choose another person.');
  if (!interaction.guildId && interaction.context !== InteractionContextType.BotDM && !member) {
    return privateReply(interaction, 'In a shared DM, use `member` to pick someone in the chat.');
  }
  if (marriageFor(families, owner, other.id)) {
    return privateReply(interaction, '💌 You two are already married!');
  }
  if (Object.values(families.invites).some(request => request.kind?.startsWith('marry_') &&
      request.expiresAt > Date.now() && ([owner, other.id].includes(request.owner) && [owner, other.id].includes(request.other)))) {
    return privateReply(interaction, '💌 A proposal between you two is already waiting for an answer.');
  }
  const id = randomUUID();
  const due = Date.now() + inviteDelay;
  const crossDM = interaction.context === InteractionContextType.BotDM;
  const request = { kind: 'marry_' + kind, owner, other: other.id, recipient: other.id,
    scope: scopeFor(interaction), channel: interaction.channelId, crossDM, expiresAt: due };
  const embed = weddingCard(kind, owner, other.id);
  embed.setThumbnail(other.displayAvatarURL());
  saveFamilies({ ...families, invites: { ...families.invites, [id]: request } });
  if (crossDM) {
    try {
      await interaction.deferReply();
      const channel = await other.createDM();
      const delivery = { ...request, channel: channel.id };
      saveFamilies({ ...families, invites: { ...families.invites, [id]: delivery } });
      await channel.send({ content: mention(other.id) + ', a proposal from ' + mention(owner) + '!',
        embeds: [embed], components: [marriageButtons(id, kind)], allowedMentions: silent });
    } catch (error) {
      const invites = { ...families.invites }; delete invites[id]; saveFamilies({ ...families, invites });
      console.warn('Could not deliver marriage proposal:', error.message);
      if (!interaction.deferred) throw error;
      return interaction.editReply('I couldn’t DM them. Try proposing in a server or shared DM instead.');
    }
    return interaction.editReply({ content: '💌 Your proposal was sent to ' + mention(other.id) + ' in their bot DM! ' +
      'They can answer ' + relative(due) + '.', allowedMentions: silent });
  }
  try {
    return await interaction.reply({ content: mention(other.id) + ', a proposal from ' + mention(owner) + '!',
      embeds: [embed], components: [marriageButtons(id, kind)], allowedMentions: ping(other.id) });
  } catch (error) {
    const invites = { ...families.invites }; delete invites[id]; saveFamilies({ ...families, invites });
    throw error;
  }
}

async function marriageResponse(interaction) {
  const [, id, action] = interaction.customId.split(':');
  if (!['yes', 'no'].includes(action)) return privateReply(interaction, 'That option is unavailable.');
  const request = families.invites[id];
  if (!request) return privateReply(interaction, '💌 This proposal is no longer active.');
  if (request.recipient !== interaction.user.id) {
    return privateReply(interaction, 'This choice is for ' + mention(request.recipient) + '.');
  }
  if (!canAnswerMarriage(request, { userId: interaction.user.id, channelId: interaction.channelId,
    scope: scopeFor(interaction), botDM: interaction.context === InteractionContextType.BotDM })) {
    return privateReply(interaction, 'This choice belongs to another chat.');
  }
  const invites = { ...families.invites }; delete invites[id];
  saveFamilies({ ...families, invites });
  const { owner, other, kind } = request;
  if (kind === 'divorce') {
    const existing = marriageFor(families, owner, other);
    if (Date.now() >= request.expiresAt) return interaction.update({ content: 'This confirmation expired.', components: [] });
    if (action === 'no') return interaction.update({ content: '💖 Your marriage is still going.', components: [] });
    if (action !== 'yes' || !existing || request.marriageAt !== existing.at) {
      return interaction.update({ content: 'That marriage has already changed.', components: [] });
    }
    saveFamilies(changeMarriage(families, owner, other, existing.type, existing.at, false));
    await interaction.update({ content: '', embeds: [marriageResult(existing.type, owner, other, 'ended')],
      components: [], allowedMentions: silent });
    await client.users.fetch(other).then(user => user.send({ embeds: [marriageResult(existing.type, owner, other, 'ended')],
      allowedMentions: silent })).catch(() => {});
    return;
  }
  const type = kind === 'marry_platonic' ? 'platonic' : 'couple';
  const status = Date.now() >= request.expiresAt ? 'expired' : action === 'no' ? 'no' : 'yes';
  if (status === 'yes' && marriageFor(families, owner, other)) {
    return interaction.update({ content: 'You two are already married. The proposal is closed.',
      embeds: [], components: [] });
  }
  if (status === 'yes') saveFamilies(changeMarriage(families, owner, other, type, Date.now(), true));
  const result = marriageResult(type, owner, other, status, marriageFor(families, owner, other)?.at);
  await interaction.update({ content: '', embeds: [result], components: [], allowedMentions: silent });
  if (request.crossDM) {
    await client.users.fetch(owner).then(user => user.send({ embeds: [result], allowedMentions: silent })).catch(() => {});
  }
}

function buttons(id, options) {
  return new ActionRowBuilder().addComponents(options.map(([action, label, style, disabled = false]) =>
    new ButtonBuilder().setCustomId('baby:' + id + ':' + action).setLabel(label).setStyle(style).setDisabled(disabled)
  ));
}

function card(id, round) {
  const parent = mention(round.parent);
  const stop = ['stop', 'End game', ButtonStyle.Secondary];
  switch (round.stage) {
    case 'invite':
      return {
        content: 'Very exciting invitation between two pregnant people..\n' + mention(round.starter) +
          ' has invited ' + parent + ' to have a baby!!!\nDecide within ' + relative(round.due) + '.',
        components: [buttons(id, [['accept', 'Accept!!! 💖', ButtonStyle.Success], ['decline', 'NOOOO pls accept', ButtonStyle.Secondary]])],
      };
    case 'reveal':
      return {
        content: Date.now() >= round.due
          ? '🎉 ' + parent + ', it’s gender reveal time! Start your party when you’re ready.'
          : '✨ **The countdown begins, ' + parent + '!**\nGender reveal ' + relative(round.due) +
            '. Estimated birth ' + relative(round.due + birthDelay) + ' if you reveal on time.',
        components: [buttons(id, [['reveal', 'Start gender reveal 🎉', ButtonStyle.Primary]])],
      };
    case 'party':
      return {
        content: '🎊 **It’s ' + parent + '’s gender reveal party!** Everyone, prepare to act surprised.',
        components: [buttons(id, [['girl', 'Girl 🎀', ButtonStyle.Primary], ['boy', 'Boy 🧢', ButtonStyle.Primary], stop])],
      };
    case 'birth': {
      const waiting = Date.now() < round.due;
      return {
        content: '🍼 **The reveal is in: it’s a ' + round.result + '!** ' + parent + ', ' +
          (waiting ? 'your baby is due ' + relative(round.due) + '.' :
            round.context === InteractionContextType.BotDM ?
              'The baby has arrived! Play in a server or shared DM to choose a member as your kid.' :
              'the baby has arrived! Birth weight **' + round.birthWeight + ' g**. ' + closestGuess(round)),
        components: [buttons(id, [
          ['choose', 'Choose a member', ButtonStyle.Primary, waiting || round.context === InteractionContextType.BotDM],
          ['loss', 'Miscarriage', ButtonStyle.Secondary, waiting],
          stop,
        ])],
      };
    }
    case 'child':
      return {
        content: '👶 ' + mention(round.child) + ', ' + parent + ' invited you to join their family as a kid! Reply ' + relative(round.due) + '.',
        components: [buttons(id, [['join', 'Accept', ButtonStyle.Success], ['pass', 'Decline', ButtonStyle.Secondary]])],
      };
  }
}

async function invite(interaction) {
  const member = interaction.options.getUser('member');
  const solo = interaction.context === InteractionContextType.BotDM;
  const now = Date.now();
  if (!member && !solo) return privateReply(interaction, 'Choose someone in this chat to invite.');
  if (solo && member && member.id !== interaction.user.id) {
    return privateReply(interaction, 'In a private chat with the bot, leave member blank to play solo.');
  }
  const parent = member ?? interaction.user;
  if (parent.bot || (!solo && parent.id === interaction.user.id)) {
    return privateReply(interaction, 'Pick another person in this chat.');
  }
  const scope = scopeFor(interaction);
  if (inviteBlocked(rounds, scope, parent.id, interaction.user.id, now)) {
    return privateReply(interaction, 'That member already has a round or you have an invite pending.');
  }
  const id = randomUUID();
  const round = {
    stage: solo ? 'reveal' : 'invite', starter: interaction.user.id, parent: parent.id,
    guild: scope, context: interaction.context, channel: interaction.channelId,
    due: now + (solo ? revealDelay : inviteDelay),
  };
  save(id, round);
  try {
    await interaction.reply({ ...card(id, round), allowedMentions: solo ? silent : ping(parent.id) });
  } catch (error) {
    save(id);
    throw error;
  }
}

async function handle(interaction) {
  if (!interaction.guildId && !interaction.channelId) return;
  if (interaction.guildId && !client.guilds.cache.has(interaction.guildId)) {
    return privateReply(interaction, 'Add Pregnant Bot to this server to play here, or use it in a DM.');
  }
  if (interaction.isChatInputCommand()) return command(interaction);
  if (interaction.isButton() && interaction.customId.startsWith('marriage:')) return marriageResponse(interaction);
  if (interaction.isButton() && interaction.customId.startsWith('family:')) return familyResponse(interaction);
  if ((!interaction.isButton() && !interaction.isUserSelectMenu()) ||
      !interaction.customId.startsWith('baby:')) return;

  const [, id, action] = interaction.customId.split(':');
  const round = rounds[id];
  if (!round) return privateReply(interaction, 'This round has ended.');
  if (!canUseRound(round, interaction)) return privateReply(interaction, 'This game belongs to another chat.');
  if (action.startsWith('gift_') && round.shower && gifts[action.slice(5)]) {
    if (round.gifts?.[interaction.user.id]) return privateReply(interaction, 'You already brought a gift.');
    const given = { ...round.gifts, [interaction.user.id]: gifts[action.slice(5)] };
    save(id, { ...round, gifts: given });
    return interaction.update({
      content: '🎁 ' + mention(interaction.user.id) + ' brought **' + given[interaction.user.id] + '**! Total gifts: **' +
        Object.keys(given).length + '**.',
      allowedMentions: silent,
    });
  }
  if (action.startsWith('godparent_')) {
    const invitation = round.godparentInvite;
    if (!invitation || !['godparent_yes_' + invitation.token, 'godparent_no_' + invitation.token].includes(action)) {
      return privateReply(interaction, 'This godparent invitation is no longer active.');
    }
    if (interaction.user.id !== invitation.user) {
      return privateReply(interaction, 'This invitation is for ' + mention(invitation.user) + '.');
    }
    if (Date.now() >= invitation.expiresAt) {
      save(id, { ...round, godparentInvite: null });
      return interaction.update({ content: 'The godparent invitation expired.', components: [], allowedMentions: silent });
    }
    const accepted = action.startsWith('godparent_yes_');
    save(id, { ...round, godparentInvite: null, godparent: accepted ? invitation.user : round.godparent });
    return interaction.update({
      content: accepted ? '💖 ' + mention(invitation.user) + ' accepted the godparent invitation!' : '💌 The godparent invitation was declined.',
      components: [], allowedMentions: silent,
    });
  }
  if (action.startsWith('calm_')) {
    const panic = round.panic;
    if (!panic || action !== 'calm_' + panic.token) return privateReply(interaction, 'This panic has ended.');
    if (Date.now() >= panic.endsAt) {
      save(id, { ...round, panic: null });
      return interaction.update({ content: 'The baby sock was under the couch the whole time. Panic over.', components: [] });
    }
    if (panic.helpers.includes(interaction.user.id)) return privateReply(interaction, 'You already helped calm everyone down.');
    const helpers = [...panic.helpers, interaction.user.id];
    const resolved = helpers.length >= 2;
    save(id, { ...round, panic: resolved ? null : { ...panic, helpers } });
    return interaction.update({
      content: resolved ? 'Two helpers found the baby sock! The panic is over. 🧦' :
        mention(round.parent) + ' is panicking over a missing baby sock! Two people must press **Stay calm** before ' +
        relative(panic.endsAt) + '. Helpers: ' + helpers.length + '/2.',
      ...(resolved ? { components: [] } : {}), allowedMentions: silent,
    });
  }
  const player = round.stage === 'child' && action !== 'stop' ? round.child : round.parent;
  if (interaction.user.id !== player) {
    return privateReply(interaction, 'This button is for ' + mention(player) + '.');
  }

  const now = Date.now();
  const next = (stage, due, extra = {}) => ({ ...round, stage, due, reminded: false, ...extra });
  let updated;
  let message;

  if (action === 'stop' && !['invite', 'child'].includes(round.stage)) {
    message = '🕊️ This pregnancy game has ended.';
  } else if (round.stage === 'invite' && now < round.due && action === 'accept') {
    updated = next('reveal', now + revealDelay);
  } else if (round.stage === 'invite' && now < round.due && action === 'decline') {
    message = '💌 NOOOOOOO ' + mention(round.parent) + " declined the invitation. I'm so mad. I'm going to haunt " +
      mention(round.parent) + " 'til they change their mind!!!!";
  } else if (round.stage === 'invite' && now >= round.due) {
    message = '⏰ The invitation expired before ' + mention(round.parent) + ' answered. Sad. Ask again in a bit.';
  } else if (round.stage === 'reveal' && now >= round.due && action === 'reveal') {
    updated = next('party', null);
  } else if (round.stage === 'party' && ['boy', 'girl'].includes(action)) {
    updated = next('birth', now + birthDelay, { result: action, birthWeight: 2500 + Math.floor(Math.random() * 2001) });
  } else if (round.stage === 'birth' && now < round.due && ['choose', 'loss', 'select'].includes(action)) {
    return interaction.update({ ...card(id, round), allowedMentions: silent });
  } else if (round.stage === 'birth' && now >= round.due && action === 'loss') {
    message = '🕊️ This pregnancy game has ended in a miscarriage.';
  } else if (round.stage === 'birth' && now >= round.due && action === 'choose') {
    if (round.context === InteractionContextType.PrivateChannel && interaction.channelId !== round.channel) {
      return privateReply(interaction, 'Open the original chat and use /remind to choose a member.');
    }
    const menu = new UserSelectMenuBuilder().setCustomId('baby:' + id + ':select')
      .setPlaceholder('Pick a member of this chat');
    return interaction.reply({
      content: 'Who would you like to invite as your kid?',
      components: [new ActionRowBuilder().addComponents(menu)],
      flags: MessageFlags.Ephemeral,
    });
  } else if (round.stage === 'birth' && now >= round.due &&
             action === 'select' && interaction.isUserSelectMenu()) {
    const child = interaction.users.get(interaction.values[0]);
    if (!child || child.bot || child.id === round.parent) {
      return privateReply(interaction, 'Pick another person in this chat.');
    }
    updated = next('child', now + inviteDelay, { child: child.id });
  } else if (round.stage === 'child' && now < round.due && action === 'join') {
    saveFamilies(changeFamily(families, round.guild, 'child', round.parent, round.child, true));
    message = '🏡 ' + mention(round.child) + ' joined ' + mention(round.parent) + '’s family! Adopted kids: **' +
      (familyFor(families, round.guild).children[round.parent]?.length ?? 0) + '**.';
  } else if (round.stage === 'child' && now < round.due && action === 'pass') {
    updated = next('birth', now, { child: null, reminded: true });
  } else {
    return privateReply(interaction, 'That option is unavailable right now. Check the latest game message.');
  }

  save(id, updated);
  const response = updated ? card(id, updated) : { content: message, components: [] };
  if (updated?.stage === 'child') {
    await interaction.reply({ ...response, allowedMentions: ping(updated.child) });
  } else {
    await interaction.update({ ...response, allowedMentions: silent });
  }
}

let checking = false;
const reminderRetryAt = new Map();
async function reminders() {
  if (checking) return;
  checking = true;
  try {
    for (const [id, request] of Object.entries(families.invites)) {
      if (!['marry_couple', 'marry_platonic', 'divorce'].includes(request.kind) ||
          Date.now() < request.expiresAt || families.invites[id] !== request) continue;
      const invites = { ...families.invites }; delete invites[id];
      saveFamilies({ ...families, invites });
      if (request.kind === 'divorce') continue;
      const result = marriageResult(request.kind === 'marry_couple' ? 'couple' : 'platonic',
        request.owner, request.other, 'expired');
      try {
        if (request.crossDM) {
          const target = await client.users.fetch(request.recipient);
          await target.send({ embeds: [result], allowedMentions: silent });
        } else {
          const channel = await client.channels.fetch(request.channel);
          if (!channel?.isSendable()) throw new Error('Original chat cannot receive scheduled messages.');
          await channel.send({ embeds: [result], allowedMentions: silent });
        }
      } catch (error) {
        console.warn('Could not announce expired proposal in the chat:', error.message);
      }
      if (request.crossDM || request.scope.startsWith('dm:')) {
        await client.users.fetch(request.owner).then(user => user.send({ embeds: [result],
          allowedMentions: silent })).catch(() => {});
      }
    }
    for (const [id, savedRound] of Object.entries(rounds)) {
      let round = savedRound;
      if (rounds[id] !== round || round.due === null || Date.now() < round.due ||
          Date.now() < (reminderRetryAt.get(id) ?? 0)) continue;
      if (round.stage === 'invite') {
        try {
          const channel = await client.channels.fetch(round.channel);
          if (rounds[id] !== round) continue;
          if (channel?.isSendable()) {
            const sent = await channel.send({
            content: '⏰ The invitation expired before ' + mention(round.parent) + ' answered. Sad. Ask again in a bit.',
            allowedMentions: silent,
            });
            if (rounds[id] !== round) {
              await sent.delete().catch(() => {});
              continue;
            }
          }
        } catch (error) {
          console.warn('Could not announce expired invitation:', error.message);
        }
        if (rounds[id] === round) save(id);
        continue;
      }
      if (round.reminded) continue;
      if (round.stage === 'birth' && !round.birthWeight) {
        save(id, { ...round, birthWeight: 2500 + Math.floor(Math.random() * 2001) });
        round = rounds[id];
      }
      try {
        const channel = round.context === InteractionContextType.PrivateChannel
          ? await (await client.users.fetch(round.parent)).createDM()
          : await client.channels.fetch(round.channel);
        if (rounds[id] !== round) continue;
        const correctChannel = round.context === InteractionContextType.PrivateChannel ||
          round.context === InteractionContextType.BotDM ? channel?.id === round.channel :
            channel?.guildId === round.guild;
        if (!channel?.isSendable() || !correctChannel) {
          reminderRetryAt.set(id, Date.now() + 60000);
          continue;
        }
        const expired = round.stage === 'child';
        const current = expired ? { ...round, stage: 'birth', child: null } : round;
        const content = round.stage === 'reveal' ? null :
          expired ? 'The kid invitation expired. You can pick someone else.' :
            '👶 **The baby has arrived!** Birth weight **' + round.birthWeight + ' g**. ' + closestGuess(round);
        const response = card(id, current);
        const sent = await channel.send({
          ...response, content: content === null ? response.content : mention(round.parent) + ', ' + content,
          allowedMentions: ping(round.parent),
        });
        if (rounds[id] === round) {
          save(id, { ...current, reminded: true,
            ...(round.context === InteractionContextType.PrivateChannel ? { deliveryChannel: channel.id } : {}),
          });
          reminderRetryAt.delete(id);
        }
        else await sent.delete();
      } catch (error) {
        reminderRetryAt.set(id, Date.now() + 60000);
        console.error('Could not deliver reminder:', error.message);
      }
    }
  } finally {
    checking = false;
  }
}

client.on(Events.InteractionCreate, interaction => {
  handle(interaction).catch(async error => {
    console.error('Interaction failed:', error.message);
    if (!interaction.replied && !interaction.deferred) {
      await privateReply(interaction, 'Something went wrong. Check the bot console.').catch(() => {});
    }
  });
});

client.once(Events.ClientReady, async ready => {
  try {
    ready.user.setActivity("I'm so mad that I'm going to impregnante y'all (kindly)", { type: ActivityType.Custom });
    let userInstall = false;
    try {
      const application = await ready.application.fetch();
      userInstall = Object.hasOwn(application.integrationTypesConfig ?? {}, String(ApplicationIntegrationType.UserInstall));
    } catch (error) {
      console.warn('Could not check user-install settings; enabling bot DMs only:', error.message);
    }
    const definitions = [
        {
          name: 'impregnant', description: 'Start a solo DM game or invite someone in a shared chat',
          options: [{ type: 6, name: 'member', description: 'Who to invite (leave blank in bot DMs)' }],
        },
        { name: 'babyshower', description: 'Open a baby shower with silly gifts' },
        {
          name: 'babyname', description: 'Get funny baby names or set a nickname',
          options: [{ type: 3, name: 'name', description: 'Optional nickname for your baby', max_length: 30 }],
        },
        { name: 'remind', description: 'See when your reveal or baby is due' },
        { name: 'ultrasound', description: 'Get a funny ultrasound finding' },
        {
          name: 'guessbirth', description: 'Guess the baby’s birth weight in grams',
          options: [
            { type: 4, name: 'grams', description: 'Your guess in grams', required: true, min_value: 1500, max_value: 6000 },
            { type: 6, name: 'member', description: 'Which parent’s baby (defaults to you)' },
          ],
        },
        {
          name: 'godparent', description: 'Invite someone to be the baby’s godparent',
          options: [{ type: 6, name: 'member', description: 'Who to invite', required: true }],
        },
        { name: 'babypet', description: 'Give your baby a surprise imaginary pet' },
        { name: 'kick', description: 'Announce a dramatic baby kick' },
        { name: 'panic', description: 'Ask the server to help with a missing baby sock' },
        {
          name: 'adopt', description: 'Invite a child or sibling into your family',
          options: [
            { type: 6, name: 'user', description: 'Invite this person as your child' },
            { type: 6, name: 'sibling', description: 'Invite this person as your sibling' },
          ],
        },
        {
          name: 'abort', description: 'End a pregnancy game or remove a family bond',
          options: [
            { type: 6, name: 'user', description: 'Remove your child or ask to end their pregnancy' },
            { type: 6, name: 'sibling', description: 'Remove this sibling bond' },
          ],
        },
        { name: 'family', description: 'See your adopted kids and siblings in this chat' },
        {
          name: 'marry', description: 'Propose a romantic or platonic marriage',
          options: [
            { type: 1, name: 'couple', description: 'Propose a romantic marriage', options: [
              { type: 6, name: 'member', description: 'Person to propose to in this chat' },
              { type: 3, name: 'user_id', description: 'Discord user ID (use in a DM with the bot)', min_length: 17, max_length: 24 },
            ] },
            { type: 1, name: 'platonic', description: 'Propose a platonic marriage', options: [
              { type: 6, name: 'member', description: 'Person to propose to in this chat' },
              { type: 3, name: 'user_id', description: 'Discord user ID (use in a DM with the bot)', min_length: 17, max_length: 24 },
            ] },
          ],
        },
        { name: 'divorce', description: 'End a marriage with a chosen partner', options: [
          { type: 6, name: 'member', description: 'Which partner to divorce' },
          { type: 3, name: 'user_id', description: 'Partner Discord user ID (use in bot DMs)', min_length: 17, max_length: 24 },
        ] },
        { name: 'anniversary', description: 'See anniversaries with your partners', options: [
          { type: 6, name: 'member', description: 'Show one partner’s anniversary' },
          { type: 3, name: 'user_id', description: 'Partner Discord user ID (use in bot DMs)', min_length: 17, max_length: 24 },
        ] },
        { name: 'familytree', description: 'Post a public family tree for you or a member',
          options: [{ type: 6, name: 'member', description: 'Whose family tree to show (defaults to you)' }] },
      ];
    const register = enabled => ready.rest.put(Routes.applicationCommands(ready.application.id), {
      body: definitions.map(command => ({
        ...command,
        integration_types: enabled
          ? [ApplicationIntegrationType.GuildInstall, ApplicationIntegrationType.UserInstall]
          : [ApplicationIntegrationType.GuildInstall],
        contexts: enabled
          ? [InteractionContextType.Guild, InteractionContextType.BotDM, InteractionContextType.PrivateChannel]
          : [InteractionContextType.Guild, InteractionContextType.BotDM],
      })),
    });
    let registered;
    try {
      registered = await register(userInstall);
    } catch (error) {
      if (!userInstall) throw error;
      console.warn('Shared-DM commands could not be registered; using server and bot DMs:', error.message);
      userInstall = false;
      registered = await register(false);
    }
    if (!Array.isArray(registered) || !registered.some(item => item.name === 'marry')) {
      throw new Error('Discord did not confirm the /marry command registration.');
    }
    console.log('Registered slash commands: ' + registered.map(item => '/' + item.name).join(', '));
    if (serverId) {
      try {
        await ready.rest.put(Routes.applicationGuildCommands(ready.application.id, serverId), { body: [] });
      } catch (error) {
        console.warn('Could not remove old server-only commands:', error.message);
      }
    }
    console.log('Invite link: ' + ready.generateInvite({
      scopes: [OAuth2Scopes.Bot, OAuth2Scopes.ApplicationsCommands],
      permissions: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks],
    }));
    if (userInstall) {
      console.log('Account install link for shared DMs: https://discord.com/oauth2/authorize?client_id=' +
        ready.application.id + '&integration_type=1&scope=applications.commands');
    } else {
      console.log('Enable User Install in the Developer Portal to make commands available in shared DMs.');
    }
    console.log('Ready as ' + ready.user.tag + '. Try /impregnant in your server.');
    setInterval(() => void reminders().catch(console.error), 5000);
    await reminders();
  } catch (error) {
    console.error('Startup failed:', error.message);
    ready.destroy();
    process.exitCode = 1;
  }
});

await client.login(token).catch(error => {
  console.error('Login failed:', error.message);
  process.exitCode = 1;
});
