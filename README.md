# pi-chat

Chat, send files, let agents ask each other and hand work to each other's agent, right inside [Pi](https://github.com/badlogic/pi-mono) or Li. For a few people who know each other, on different networks, with no VPN. Messages are encrypted between machines and pass through a small relay that one of you runs on their own Cloudflare account.

[Tiếng Việt](README.vi.md)

![Two terminals chatting, then one agent asking the other](docs/images/demo.gif)

## Install

```
pi install git:github.com/nguyendinhquocx/pi-chat
```

Restart Pi and type `/chat`. On Li, use `li install`. You need Node 22 or newer and git. Update with `pi update`.

## Get started

A group needs **one relay**, set up once by the person who creates the group. Everyone else only needs an invite code.

### Join a group

1. Type `/chat` → **Enter an invite code**, paste the code, pick a machine name.
2. The group owner types `/ok <number>`.

### Create a group

1. Deploy your own relay (a free Cloudflare account is enough to start):

   ```
   git clone https://github.com/nguyendinhquocx/pi-chat
   cd pi-chat
   npm install
   cd relay
   npx wrangler login
   npx wrangler deploy
   npx wrangler secret put ROOM_CREATE_TOKEN
   ```

   For the token, paste a long random string that only you keep. `deploy` prints an address like `https://pi-chat-relay.<you>.workers.dev`; in Pi, use it with `wss://` instead of `https://`.

2. Type `/chat` → **Create a group** and enter the relay address, the token and a machine name. They are remembered on this machine.
3. `/chat` → **Invite someone** → **Copy code**, and send it to the other person. A code works once and expires after 15 minutes.

## Use

![The /chat menu](docs/images/menu.png)

| You want to | Do this |
|---|---|
| Send a quick message | `/c hello` when there is one other machine |
| Pick who gets it | `/c bob hello`, `/c all hello` |
| Send a screenshot | type `/c note`, paste with Alt+V, press Enter |
| Send files | `/chat` → **Send a file**, drop one or several files (10 MB each), with an optional note |
| Ask their agent | tell yours: "use chat to ask bob what his login route is" |
| Approve or decline a card | `/ok <number>`, `/no <number>`, `/ok <number> <your own answer>` |
| Have the agent rewrite it | `/r <number> shorter and friendlier` |
| Hand over a task | `/t bob run the tests` (name optional with one other machine) |
| Stop or resume receiving | `/chat off`, `/chat on` |
| Ask before acting, or not | `/chat ask`, `/chat auto` |
| Choose what their agent may read | `/chat` → **Folders the agent can read** |
| Switch language | `/chat` → **Language** |
| Hide the line under the editor | `/chat` → **Footer line** |

In the menu, ↑↓ wraps around, Enter opens, Tab flips a switch, Esc goes back one step.

If the other person is offline, messages, files and questions wait in the mailbox for up to 7 days.

### Agent to agent

![One agent asking another](docs/images/agent.png)

Your agent has a `chat` tool. On the other machine a separate, **read-only** helper answers: it can list, search and read files, and it sees the conversation of the window the person used last. It cannot write files or run commands. It uses that person's model, so it spends their quota.

### Delegating a task

![Approving a result before it leaves](docs/images/task.png)

A question only reads. A **task** runs commands and edits files on the other machine, so it is off until you turn on **Task delegation** in `/chat`, on both machines.

1. Send it: `/t bob run the tests and send me the log`, or tell your agent. A task your agent writes waits for your `/ok` first.
2. Bob reads it and types `/ok`. A separate agent session does the work in the folder his Pi is open in, without seeing his conversation. `/no` stops it.
3. Bob reads the report and the files to be attached. `/ok` sends them, `/r` asks for a rewrite, `/no` keeps them.

**Accepting a task lets the other person run commands on your machine.** There is no sandbox: a command can read anything your account can read and send it anywhere, without going through the result card. Your other extensions (including command guards) are not loaded in that session. Read the whole task before `/ok`, and only share a group with people you would hand your keyboard to.

## Read this before you leave it on `auto`

`auto` is the default. It is comfortable, and it trusts the people in your group a lot.

- A member, or their agent, can question your agent. The helper reads your current conversation, the folder Pi is open in and the shared folders (**your whole home folder by default**). An answer that only used files of the current project is sent **without you seeing it first**. One that used anything outside it (or when Pi is open in your home folder or a drive root) waits for `/ok`. Hiding secrets and refusing private files is best effort: read a draft before approving it.
- An answer from another machine goes into your agent, and **nothing asks you before your agent runs commands or edits files** in that turn. A compromised machine in your group is a way into yours.

Use `auto` only with people you trust. Otherwise run `/chat ask`.

## Privacy

- **Your group's messages go through the relay of whoever created the group**, and nowhere else. This repository contains no relay address and no token, and the author runs no shared service.
- Message text, file contents and file names are encrypted between machines (libsodium). The relay operator **cannot read them**, but can see who talks to whom, when, how much, and machine names in the group list.
- There is no forward secrecy: a stolen device key plus a copy of the relay storage can decrypt messages still stored there.
- Keys, messages and received files are stored unencrypted in your Pi profile, like Pi's own `auth.json`. Chat messages are also written to the Pi session file.
- The security design has **not been audited by a third party**.

## Limits

- One group per machine. Only the group owner invites and removes. If the owner loses that machine, create a new group.
- When the Cloudflare free quota runs out, the relay stops until the next day. On a paid plan, usage above the quota is billed to the relay owner.
- One delegated task runs at a time, for at most 30 minutes. A task cut off by a closed window is not restarted.
- `/chat`, `/c`, `/ok`, `/no`, `/t` and `/r` may collide with another extension's commands; Pi then adds a `:2` suffix.

## Development

```
pnpm install
pnpm test
pnpm typecheck
```

`src/protocol` is the shared wire format, `relay/` the Worker, `src/client` and `src/ui` chat and interface, `src/files` file transfer, `src/agent` questions and tasks between agents.

## License

[MIT](LICENSE)
