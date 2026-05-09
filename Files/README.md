# F-Chat KoboldCPP Bot

A standalone bot that logs into F-Chat as your character and automatically
handles all incoming private messages using KoboldCPP. Each user gets their
own isolated conversation history — context never bleeds between users.

---

## Requirements

- **Node.js** (LTS) — https://nodejs.org/
- **KoboldCPP** running locally — https://github.com/LostRuins/koboldcpp
- An **F-List account** with the character you want the bot to play

---

## Setup (3 steps)

### 1. Install Node.js
Download and install from https://nodejs.org/ — use the LTS version.

### 2. Configure the bot
- Copy `config.example.json` → `config.json`  
  (or just double-click `start.bat` and it'll do this for you)
- Open `config.json` in Notepad and fill in:

```json
{
  "fchat": {
    "account": "YourFListUsername",
    "password": "YourFListPassword",
    "characterName": "Your Character Name"
  }
}
```

- Fill in the `persona.systemPrompt` with your character's personality,
  background, kinks/limits, etc. Use `{{char}}` for your character's name
  and `{{user}}` for whoever is messaging them.

### 3. Start KoboldCPP
Run KoboldCPP with your model loaded. Default port is 5001.
```
koboldcpp.exe --model yourmodel.gguf
```

---

## Running the Bot

Double-click **`start.bat`**

That's it. The bot will:
1. Check KoboldCPP is reachable
2. Log into F-Chat
3. Set your character's status
4. Start handling incoming PMs automatically

Press `Ctrl+C` to stop.

---

## Config Reference

| Setting | What it does |
|---------|-------------|
| `fchat.account` | Your F-List login username |
| `fchat.password` | Your F-List password |
| `fchat.characterName` | The character the bot logs in as (must belong to your account) |
| `fchat.status` | Online status: `online`, `away`, `busy`, `dnd`, `looking` |
| `fchat.statusMessage` | The status message shown on your profile |
| `kobold.endpoint` | URL of your KoboldCPP instance |
| `kobold.maxLength` | Max tokens per reply (250 = ~200 words) |
| `kobold.contextSize` | Token budget for conversation history |
| `kobold.temperature` | Creativity: 0.5 = focused, 1.2 = very creative |
| `kobold.repPen` | Repetition penalty — 1.1 is a good default |
| `kobold.stopSequences` | Where generation stops — `["\n"]` keeps replies to one paragraph per turn |
| `persona.systemPrompt` | Your character's full persona. Use `{{char}}` and `{{user}}` |
| `bot.replyDelayMs` | Milliseconds to wait before sending (simulates typing) |
| `bot.blacklist` | Array of character names that will never get a reply |
| `bot.whitelist` | If non-empty, ONLY these characters get replies |
| `bot.clearContextOnDisconnect` | Wipe a user's history when they go offline |

---

## How Per-User Context Works

Every character who PMs your bot gets their own conversation history:

```
UserA history:  [UserA: "hello", Bot: "hi!", UserA: "want to rp?", ...]
UserB history:  [UserB: "hey there", Bot: "greetings!", ...]
```

When UserA sends a message, only UserA's history is sent to KoboldCPP.
When UserB sends a message a second later, only UserB's history goes to KoboldCPP.
There is zero bleed between conversations.

If a user's history gets very long, the oldest messages are quietly dropped
to stay within the context window — the most recent exchanges are always kept.

---

## Tips for the Persona Prompt

This is the most important part. Example:

```
You are Lyra, a mischievous silver-furred fox living in a fantasy city. 
You are currently chatting with {{user}} on F-Chat.

Personality: Playful, witty, a little teasing. You enjoy banter.
Likes: Adventure, magic, good conversation.
Limits: [list your limits here]

Write in third person, past tense. Keep replies to 1-3 paragraphs.
Match the energy of {{user}}'s messages.
```

---

## Troubleshooting

**"Cannot reach KoboldCPP"** — Make sure KoboldCPP is running before the bot. Check the port matches `kobold.endpoint` in config.

**"F-List ticket error"** — Double-check your account/password in config.json.

**Replies are cutting off** — Increase `kobold.maxLength` or remove `"\n"` from `stopSequences`.

**Replies are too long / rambling** — Lower `temperature`, increase `repPen`, or add instructions to your persona prompt like "Keep replies concise."
