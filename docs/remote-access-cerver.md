# Reach a self-hosted CloudCLI UI from anywhere with Cerver

Self-hosted CloudCLI UI answers at `[yourip]:3001`, which works on your home or office network. To open it from your phone or laptop anywhere else, without opening a port or setting up a tunnel, put your devices in one private network with [Cerver](https://cerver.ai) (WireGuard) and let CloudCLI UI listen only on that network.

```
phone / laptop  ->  Cerver private network (WireGuard)  ->  your machine :3001
```

Cerver runs on macOS, Linux and Android today. Windows is not supported yet.

## 1. Put your machine in the network

On the machine that runs Claude Code, Codex or Cursor CLI:

```bash
curl -fsSL https://cerver.ai/install.sh | bash
sudo ~/.cerver/bin/cerver net install
```

The second line asks for the machine's password once. Do the same on your laptop; on an Android phone, install the Cerver app. Then list the private addresses:

```bash
cerver net
```

```
DEVICE      ADDRESS     STATE    OS
dev-box     100.96.0.1  online   darwin
laptop      100.96.0.2  online   darwin
my-phone    100.96.0.3  online   android
```

## 2. Start CloudCLI UI on the private address

Use the machine's own address from `cerver net` as `HOST`, so CloudCLI UI answers only to devices in your network and not to everyone on the Wi-Fi it happens to be on:

```bash
HOST=100.96.0.1 cloudcli
```

(or set `HOST=100.96.0.1` in `.env` when running from source.)

Then open `http://100.96.0.1:3001` on the phone or laptop.

## 3. Create your account right away

A fresh install asks the first visitor to create the account (`/api/auth/status` answers `{"needsSetup":true}`). Open it once from one of your own devices and create the account before you leave it running. After that, every page and the live connection require that sign-in.

## Notes

- The connection between your devices is encrypted by WireGuard. CloudCLI UI's own sign-in still applies on top.
- Your machine has to be on, and online, for the phone to reach it. For an environment that does not depend on your machine, see CloudCLI Cloud.
- Tested with `npx @cloudcli-ai/cloudcli` on macOS bound to its Cerver address: from a second computer on the network, the page loads and the WebSocket upgrade reaches the server, which asks for sign-in.
