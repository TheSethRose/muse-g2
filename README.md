# Muse G2

Talk to your Muse from Even Realities G2 glasses. Hold, ask out loud, and read the answer on the lens.

Muse G2 is an Even Hub plugin plus a small bridge you run yourself. It does not replace Even AI: "Hey Even" keeps working, and Muse G2 is one more app in the glasses menu.

This is a personal project. It is not made or endorsed by Meta or Even Realities.

## How it works

```
G2 glasses  <->  Muse G2 plugin (in the Even app)  <->  your bridge  <->  musegadget service  <->  Muse
```

- The plugin records your question from the glasses microphone and sends it to your bridge.
- The bridge turns the audio into text, passes the text to Muse, and returns the answer.
- The bridge reaches Muse through Meta's [Muse Gadget SDK](https://github.com/facebookincubator/muse-gadget-sdk). The machine running it is paired with your Muse account as a gadget.
- The glasses have no speaker, so answers are text.

Everything between the plugin and Muse runs on machines you control. No third-party server is involved.

## What you need

- Even Realities G2 glasses and the Even app (built against Even Hub SDK 0.0.16 and Even app 2.5.0).
- A Muse account that can create an SDK token at [gadgets.muse.ai](https://gadgets.muse.ai/settings/sdk-tokens).
- A Linux machine with Bluetooth LE that stays on. Bluetooth is used once, for pairing. This guide assumes systemd and Python 3.9 or later.
- An HTTPS address for the bridge that your phone can reach. This guide uses [Tailscale Serve](https://tailscale.com/kb/1312/serve), which keeps the bridge private to your tailnet.
- An Even Hub developer account, [Bun](https://bun.sh), and Git, to build and install the plugin.

## Set up the Linux machine

### 1. Pair the machine with Muse

Follow the [Linux Device SDK guide](https://github.com/facebookincubator/muse-gadget-sdk/tree/main/linux). Read its warning first: a paired gadget lets Muse run commands on that machine as the account you choose. Give it an account with no sudo:

```sh
sudo useradd -m -s /bin/bash muse
bash install.sh --run-as muse --sdk-token mgst_...
```

Check that it works before going on:

```sh
sudo -u muse musegadget send-user-msg --wait 60 "Reply with one short sentence."
```

### 2. Install the bridge

```sh
git clone https://github.com/TheSethRose/muse-g2.git
cd muse-g2/bridge

sudo install -d -m 755 /opt/muse-g2-bridge
sudo install -d -m 700 /etc/muse-g2-bridge
sudo install -m 644 muse_g2_bridge.py stt_server.py /opt/muse-g2-bridge/
sudo install -m 600 env.example /etc/muse-g2-bridge/env
sudo install -m 644 muse-g2-bridge.service /etc/systemd/system/

# The token the plugin must send, and an empty token for the transcription server.
(umask 077; openssl rand -hex 32 | sudo tee /etc/muse-g2-bridge/token >/dev/null)
sudo install -m 600 /dev/null /etc/muse-g2-bridge/stt-token
```

If you chose an account other than `muse` in step 1, change `SupplementaryGroups=` in `muse-g2-bridge.service` to that account's group.

### 3. Add speech-to-text

Skip this step for a text-only setup. You can still type questions on the phone.

The bridge sends recordings to any server that answers `POST /v1/audio/transcriptions` the way OpenAI's API does. Set `MUSE_G2_STT_URL` in `/etc/muse-g2-bridge/env`, and put that server's bearer token in `/etc/muse-g2-bridge/stt-token` if it needs one.

To run transcription on the same machine with [faster-whisper](https://github.com/SYSTRAN/faster-whisper):

```sh
sudo install -d -m 755 /opt/muse-g2-stt
sudo python3 -m venv /opt/muse-g2-stt/venv
sudo /opt/muse-g2-stt/venv/bin/pip install faster-whisper
sudo install -m 644 muse-g2-stt.service /etc/systemd/system/
sudo systemctl enable --now muse-g2-stt
```

Then set this in `/etc/muse-g2-bridge/env`:

```
MUSE_G2_STT_URL=http://127.0.0.1:8795/v1/audio/transcriptions
```

The first start downloads the `small.en` model, about 500 MB. A short question takes about one second on a 16-core desktop CPU.

### 4. Start the bridge and give it an address

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now muse-g2-bridge
sudo tailscale serve --bg --https=8446 http://127.0.0.1:8794
```

Your bridge address is now `https://<machine>.<tailnet>.ts.net:8446`. Test it from another device on your tailnet:

```sh
curl https://<machine>.<tailnet>.ts.net:8446/health
```

Read the token when you need to type it into the plugin:

```sh
sudo cat /etc/muse-g2-bridge/token
```

## Build and install the plugin

The Even app only lets a plugin reach addresses listed in its manifest, so the plugin has to be built with your bridge address in it.

```sh
bun install
echo 'MUSE_G2_ORIGIN=https://<machine>.<tailnet>.ts.net:8446' > .env.local
bun run pack
```

This writes `muse-g2.ehpk`. Before uploading, change `package_id` in `app.json` to an ID of your own. Each ID belongs to one developer account.

```sh
node_modules/.bin/evenhub login
node_modules/.bin/evenhub create muse-g2.ehpk --name "Muse G2" --tagline "Ask your Muse from your glasses" --icon assets/icon.png
node_modules/.bin/evenhub testers add you@example.com
node_modules/.bin/evenhub promote 0.2.0 --to beta
```

Install it from the Even app under Me > Beta tester. Open Muse G2 on the phone once, enter the bridge address and token, and tap "Save and test".

## Use it

| On the glasses | What happens |
|---|---|
| Hold | Record while you hold. Let go to send |
| Tap | Start recording. Tap again to send. Recording also stops by itself after 30 seconds |
| Tap while it shows what it heard, or while Muse works | Cancel |
| Swipe | Scroll a long answer |
| Tap, then long press | Open the menu |
| Double tap | Exit |

The answer appears on the lens as Muse writes it. The top line shows what is happening and what the next gesture does.

The menu holds your quick asks and "New chat". After an answer it also has "Tell me more", "Shorter" and "Save to my notes". Edit the quick asks on the phone, one per line as `Label | question`, up to five. The phone page also sets how long the glasses show what they heard before sending, and lists your last 20 exchanges.

Questions go to one side chat in Muse, so the answers do not mix with your main chat on the phone. The bridge opens that chat with a note asking Muse for short, plain-text answers. Change the note with `MUSE_G2_PRIMER`.

## Bridge API

Every `/v1` route needs `Authorization: Bearer <token>`.

| Method | Path | Body | Answer |
|---|---|---|---|
| GET | `/health` | | `{"ok": true}` |
| GET | `/v1/status` | | `{"ok", "muse_name", "voice"}` |
| POST | `/v1/transcribe` | WAV audio, at most 2 MiB | `{"text"}` |
| POST | `/v1/ask` | `{"text": "..."}` | `{"reply", "partial"}` |
| POST | `/v1/ask/stream` | `{"text": "..."}` | Server-sent events: `status`, `delta`, `ping`, then `done` with `{"reply", "partial"}` or `error` |
| POST | `/v1/new` | `{}` | `{"ok": true}` |

Settings are environment variables, listed in [bridge/env.example](bridge/env.example).

## Security

- Anyone with the bridge address and token can talk to your Muse as you. Keep the bridge on a private network.
- The token is stored on the phone by the Even app. It is never part of the plugin package.
- The bridge runs as a throwaway system account with no home directory. It can reach the gadget's local socket and nothing else.
- The bridge logs the method, path and status of each request, never the content.

## Development

```sh
bun run dev        # dev server on port 5173
bun run simulate   # Even Hub simulator pointed at it
bun test           # unit tests
bun run build      # type check and bundle
```

After pulling a new version, copy `bridge/muse_g2_bridge.py` to `/opt/muse-g2-bridge/` again and run `sudo systemctl restart muse-g2-bridge`. Plugin 0.2.0 needs the `/v1/ask/stream` route.

The simulator does not have a microphone feed or the glasses' timing, so test voice on real glasses.

## License

[MIT](LICENSE). The plugin started from Even Realities' `asr` template, also MIT.
