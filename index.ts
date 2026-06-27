import {
  Client,
  GatewayIntentBits,
  Events,
  REST,
  Routes,
  SlashCommandBuilder,
} from "discord.js";
import {
  joinVoiceChannel,
  VoiceConnectionStatus,
  entersState,
  getVoiceConnection,
} from "@discordjs/voice";

const RECONNECT_DELAY_MS = 5_000;
const MAX_RECONNECT_DELAY_MS = 60_000;

function log(level: string, bot: string, msg: string, extra?: object) {
  console.log(JSON.stringify({ time: new Date().toISOString(), level, bot, msg, ...extra }));
}

function getRequiredEnv(key: string): string {
  const val = process.env[key];
  if (!val) { console.error(`[FATAL] Missing env var: ${key}`); process.exit(1); }
  return val;
}

function clientIdFromToken(token: string): string {
  return Buffer.from(token.split(".")[0], "base64").toString("utf8");
}

interface BotController {
  join: () => Promise<void>;
  leave: () => void;
}

function createBot(
  token: string,
  guildId: string,
  channelId: string,
  label: string,
): { client: Client; controller: BotController } {
  let reconnectDelay = RECONNECT_DELAY_MS;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let manualLeave = false;

  const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates],
  });

  function scheduleReconnect(): void {
    if (manualLeave || reconnectTimer) return;
    log("WARN", label, "Scheduling reconnect", { delay: reconnectDelay });
    reconnectTimer = setTimeout(() => { reconnectTimer = null; join(); }, reconnectDelay);
    reconnectDelay = Math.min(reconnectDelay * 2, MAX_RECONNECT_DELAY_MS);
  }

  async function join(): Promise<void> {
    manualLeave = false;
    try {
      const guild = await client.guilds.fetch(guildId);
      const channel = await guild.channels.fetch(channelId);
      if (!channel || !channel.isVoiceBased()) {
        log("ERROR", label, "Channel not found or not a voice channel");
        scheduleReconnect();
        return;
      }
      log("INFO", label, `Joining ${guild.name} / ${channel.name}`);
      const connection = joinVoiceChannel({
        channelId,
        guildId,
        adapterCreator: guild.voiceAdapterCreator,
        selfDeaf: true,
        selfMute: true,
        group: label,
      });
      connection.on(VoiceConnectionStatus.Disconnected, async () => {
        log("WARN", label, "Disconnected — attempting recovery");
        try {
          await Promise.race([
            entersState(connection, VoiceConnectionStatus.Signalling, 5_000),
            entersState(connection, VoiceConnectionStatus.Connecting, 5_000),
          ]);
          log("INFO", label, "Recovered");
        } catch {
          connection.destroy();
          scheduleReconnect();
        }
      });
      connection.on(VoiceConnectionStatus.Destroyed, () => {
        if (!manualLeave) scheduleReconnect();
      });
      connection.on("error", (err) => log("ERROR", label, "Voice error: " + err));
      await entersState(connection, VoiceConnectionStatus.Ready, 30_000);
      reconnectDelay = RECONNECT_DELAY_MS;
      log("INFO", label, "Voice connection ready");
    } catch (err) {
      log("ERROR", label, "Failed to join: " + err);
      scheduleReconnect();
    }
  }

  function leave(): void {
    manualLeave = true;
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    getVoiceConnection(guildId, label)?.destroy();
    log("INFO", label, "Left voice channel");
  }

  client.once(Events.ClientReady, (c) => {
    log("INFO", label, `Logged in as ${c.user.tag}`);
    join();
  });
  client.on(Events.ShardResume, () => {
    const ex = getVoiceConnection(guildId, label);
    if (!ex || ex.state.status === VoiceConnectionStatus.Destroyed) join();
  });
  client.on("error", (err) => log("ERROR", label, "Client error: " + err));
  client.login(token).catch((err) => log("ERROR", label, "Login failed: " + err));

  return { client, controller: { join, leave } };
}

async function registerCommands(token: string, guildId: string): Promise<void> {
  const clientId = clientIdFromToken(token);
  const commands = [
    new SlashCommandBuilder()
      .setName("hjoin")
      .setDescription("All bots join the voice channel")
      .setDefaultMemberPermissions("0"),
    new SlashCommandBuilder()
      .setName("hleave")
      .setDescription("All bots leave the voice channel")
      .setDefaultMemberPermissions("0"),
  ].map((c) => c.toJSON());
  try {
    await new REST().setToken(token).put(
      Routes.applicationGuildCommands(clientId, guildId),
      { body: commands },
    );
    console.log(JSON.stringify({ level: "INFO", msg: "/hjoin and /hleave registered (owner-only)", clientId }));
  } catch (err) {
    console.error(JSON.stringify({ level: "ERROR", msg: "Failed to register commands: " + err }));
  }
}

// ── Main ────────────────────────────────────────────────────────────────────

const guildId   = getRequiredEnv("DISCORD_GUILD_ID");
const channelId = getRequiredEnv("DISCORD_VOICE_CHANNEL_ID");
const ownerId   = process.env["DISCORD_OWNER_ID"] ?? "";

const TOKEN_KEYS = [
  "DISCORD_BOT_TOKEN",
  ...Array.from({ length: 36 }, (_, i) => `DISCORD_BOT_TOKEN_${i + 2}`),
];

const allControllers: BotController[] = [];
let firstClient: Client | null = null;
let firstToken: string | null = null;

for (const [i, key] of TOKEN_KEYS.entries()) {
  const token = process.env[key];
  if (!token) continue;
  const { client, controller } = createBot(token, guildId, channelId, `bot-${i + 1}`);
  allControllers.push(controller);
  if (!firstClient) { firstClient = client; firstToken = token; }
}

if (!firstClient || !firstToken || allControllers.length === 0) {
  console.error("[FATAL] No bot tokens found. Set at least DISCORD_BOT_TOKEN.");
  process.exit(1);
}

registerCommands(firstToken, guildId);

firstClient.on(Events.InteractionCreate, async (interaction) => {
  if (!interaction.isChatInputCommand()) return;

  // Owner-only check — if DISCORD_OWNER_ID is set, reject anyone else
  if (ownerId && interaction.user.id !== ownerId) {
    await interaction.reply({ content: "❌ Only the server owner can use this command.", ephemeral: true });
    return;
  }

  if (interaction.commandName === "hjoin") {
    await interaction.deferReply({ ephemeral: true });
    await Promise.allSettled(allControllers.map((c) => c.join()));
    await interaction.editReply(`✅ All ${allControllers.length} bots are joining!`);
  } else if (interaction.commandName === "hleave") {
    await interaction.deferReply({ ephemeral: true });
    for (const c of allControllers) c.leave();
    await interaction.editReply(`✅ All ${allControllers.length} bots have left!`);
  }
});

console.log(JSON.stringify({ level: "INFO", msg: `Started ${allControllers.length} bots (owner-only commands)` }));
